'use strict';
// An account whose token Discord refuses for good is removed at once, with its
// rooms, tasks and settings. Everything else that can go wrong removes nobody.
process.env.Limit = '100'; // accounts, read when the server starts
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const { HumanBehaviorSimulator } = require('../humanBehaviorModule');
const { FakeDiscord, discord, server, get, post, atDiscord, join, nextStep, sleep, until, eventsOf } = app;
const { HUB, FRIENDS, OWLS, LOUNGE, GAMING, MUSIC, CHAT } = app.places;
const { clients, playingSessions, rotations, stateCycles, voiceSessions } = server;

const HOUR = 3_600_000;
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const { json } = FakeDiscord;
const dataFile = (name) => fs.readFileSync(path.join(app.DATA_DIR, name), 'utf8');
const snapshot = () => get('/api/dashboard/snapshot');
const shown = async (name) => (await snapshot()).clients.find((client) => client.name === name);
const isSaved = (name) => server.loadAccounts().some((account) => account.name === name);
const link = (name) => post('/api/discord/connect', { name, token: discord.users.get(name).token });
/** Links accounts as the dashboard does. */
async function linkNew(...names) {
  for (const name of names) {
    discord.addUser(name, { guilds: [HUB, FRIENDS] });
    assert.equal((await link(name)).success, true, name);
  }
}
/** The person changes the password: Discord accepts the token no longer. */
const killToken = (name) => { discord.users.get(name).token = `fake.token.${name}.${Date.now()}`; };
const closeWith4004 = (name) => clients.get(name).client.emit('shardDisconnect', { code: 4004 }, 0);
const removed = (name) => until(() => !clients.has(name) && !isSaved(name), `${name} to be removed`);
async function startRotation(...accounts) {
  const { id } = await post('/api/voice/rotation/start', { accounts, guildId: HUB, channelIds: [LOUNGE, GAMING], intervalMs: HOUR });
  const task = rotations.get(id);
  await until(() => !task.running && accounts.every((name) => task.accountStatus[name]?.ok), 'the first room of the rotation');
  return task;
}
async function startPlaying(...accounts) {
  for (const account of accounts) await post('/api/playing/save', { account, guildId: HUB, channelId: CHAT, steps: [{ button: 'Not there' }], intervalMs: 60_000 });
  await post('/api/playing/start', { accounts });
}

HumanBehaviorSimulator.prototype.stepDelayMs = () => 0; // The tests skip only the waiting.
before(app.start);
after(app.stop);

describe('accounts and their tokens', { concurrency: 32 }, () => {
  test('a refused token removes the account at once with everything that is kept for it, and nobody else', async () => {
    await linkNew('gone', 'stays');
    await startPlaying('gone', 'stays');
    const rotation = await startRotation('gone', 'stays');
    const { id: cycleId } = await post('/api/voice/state-cycle/start', { accounts: ['gone'], guildId: HUB, states: [{ selfMute: true }, { selfDeaf: true }], intervalMs: HOUR });
    await until(() => !stateCycles.get(cycleId).running, 'the first state');

    killToken('gone');
    const since = Date.now();
    closeWith4004('gone');
    await removed('gone');
    assert.ok(Date.now() - since < 2500, 'without waiting for a retry');

    assert.equal(await shown('gone'), undefined);
    assert.equal(atDiscord('gone'), null, 'its connection is closed');
    assert.deepEqual(rotation.accounts, ['stays']);
    assert.equal(rotation.accountStatus.gone, undefined);
    assert.equal(stateCycles.has(cycleId), false, 'a task ends with its last account');
    assert.equal(playingSessions.has('gone'), false);
    assert.deepEqual([...voiceSessions.values()].filter(({ name }) => name === 'gone'), []);
    for (const file of ['accounts.json', 'active-tokens.json', 'failed-tokens.json', 'voice-sessions.json', 'automation-tasks.json', 'playing-sessions.json']) {
      assert.doesNotMatch(dataFile(file), /"gone"/, file);
    }
    assert.deepEqual(eventsOf('account.disconnected').filter(({ name }) => name === 'gone').map(({ source }) => source), ['token-refused']);

    assert.equal(playingSessions.get('stays').active, true);
    await nextStep(rotation);
    assert.equal(rotation.accountStatus.stays.ok, true, 'the others go on');
  });

  test('a refused request shows the dead token while the Gateway is still open', async () => {
    await linkNew('by-library', 'by-profile');
    killToken('by-library');
    await assert.rejects(clients.get('by-library').client.fetchInvite('anything'), { httpStatus: 401 });
    await removed('by-library');

    killToken('by-profile');
    const [result] = (await post('/api/profile/tags/apply', { accounts: ['by-profile'], guildId: HUB })).results;
    assert.equal(result.ok, false);
    await removed('by-profile');
  });

  test('a page that was closed meanwhile still learns which accounts were removed, but never a token', async () => {
    await linkNew('unseen');
    const { token } = discord.users.get('unseen');
    const since = Date.now();
    killToken('unseen');
    closeWith4004('unseen');
    await removed('unseen');
    const { refusedAccounts } = await snapshot();
    const record = refusedAccounts.find(({ name }) => name === 'unseen');
    assert.ok(record.at >= since && record.at <= Date.now());
    assert.deepEqual(Object.keys(record).sort(), ['at', 'name']);
    assert.match(dataFile('refused-accounts.log'), /"unseen"/, 'also after a restart');
    assert.equal(dataFile('refused-accounts.log').includes(token), false);
  });

  test('dead tokens do not stop the others from joining a server, and leave no result behind', async () => {
    discord.addInvite('owls', OWLS);
    await linkNew('dies-first', 'joins-a', 'dies-waiting', 'joins-b');
    killToken('dies-first'); // this one would look the invite up for all
    const { success, error } = await post('/api/ts/join-server-bulk', { inviteUrl: 'https://discord.gg/owls', accounts: ['dies-first', 'joins-a', 'dies-waiting', 'joins-b'], background: true });
    assert.equal(success, true, error);
    killToken('dies-waiting');
    closeWith4004('dies-waiting');
    const joins = () => get('/api/ts/joins');
    await until(async () => !(await joins()).run.active, 'the end of the run', 15_000);
    await Promise.all(['dies-first', 'dies-waiting'].map(removed));
    assert.deepEqual((await joins()).processes.map(({ account, status }) => [account, status]), [['joins-a', 'done'], ['joins-b', 'done']]);

    // The same for a check that only asks who is a member.
    discord.addInvite('owls-again', OWLS);
    await linkNew('dies-asking');
    killToken('dies-asking');
    const checked = await post('/api/ts/check-membership', { inviteUrl: 'https://discord.gg/owls-again', accounts: ['dies-asking', 'joins-a'] });
    assert.deepEqual(checked.results?.map(({ name, ok, member }) => [name, ok, member]), [['dies-asking', false, undefined], ['joins-a', true, true]], checked.error);
    await removed('dies-asking');
  });

  test('a new token of an offline account continues it, and its old token cannot remove it any more', async () => {
    const user = discord.addUser('renewed', { guilds: [HUB] });
    // As at Discord, a token starts with the id of its user.
    const tokenOf = (part) => `${Buffer.from(user.id).toString('base64')}.${part}.x`;
    user.token = tokenOf('old');
    assert.equal((await post('/api/discord/connect', { name: 'My account', token: tokenOf('old') })).success, true);
    await startPlaying('My account');
    const rotation = await startRotation('My account');
    const before = atDiscord('renewed');
    closeWith4004('My account');
    await until(() => !clients.has('My account'), 'the account to go offline');

    user.token = tokenOf('new');
    assert.equal((await post('/api/discord/connect', { token: tokenOf('new') })).name, 'My account');
    assert.deepEqual((await snapshot()).clients.filter(({ id, name }) => id === user.id || /My account/.test(name)).map(({ name, id }) => [name, id]), [['My account', user.id]], 'one entry, connected again');
    assert.equal(server.loadAccounts().find(({ name }) => name === 'My account').token, tokenOf('new'));
    await until(() => atDiscord('renewed'), 'the account to return to its room');
    assert.deepEqual(atDiscord('renewed'), before);
    assert.equal(playingSessions.get('My account').active, true);

    assert.equal((await post('/api/discord/connect', { name: 'My account', token: tokenOf('old') })).success, false);
    assert.equal(clients.has('My account') && isSaved('My account'), true);
    await nextStep(rotation);
    assert.equal(rotation.accountStatus['My account'].ok, true);
  });

  test('one refusal that Discord does not confirm removes nobody', async () => {
    await linkNew('once');
    let refusals = 1;
    discord.answers.push(({ user, endpoint }) => (user === 'once' && endpoint === '/users/@me/clan' && refusals-- > 0 ? json(401, { message: '401: Unauthorized', code: 0 }) : undefined));
    const [refused] = (await post('/api/profile/tags/apply', { accounts: ['once'], guildId: HUB })).results;
    assert.equal(refused.ok, false);
    await until(() => discord.requests.filter(({ user, endpoint, method }) => user === 'once' && endpoint === '/users/@me' && method === 'GET').length > 1, 'the second question');
    await sleep(50);
    assert.equal(clients.has('once'), true, 'the account goes on without a new login');
    assert.equal((await post('/api/profile/tags/apply', { accounts: ['once'], guildId: HUB })).results[0].ok, true);
  });

  test('a Gateway that closes although the token is good only takes the account offline for a while', async () => {
    await linkNew('closed');
    await startPlaying('closed');
    const rotation = await startRotation('closed');
    const { room } = atDiscord('closed');
    closeWith4004('closed');
    await until(() => !clients.has('closed'), 'the account to go offline');
    const [event] = eventsOf('account.offline').filter(({ name }) => name === 'closed');
    assert.match(event.error, /رفض Discord التوكن مرة/);
    assert.equal((await shown('closed')).health.credentialState, 'connection-failed');
    assert.deepEqual(rotation.accounts, ['closed']);

    assert.equal((await link('closed')).success, true, 'the next attempt brings it back');
    await until(() => atDiscord('closed'), 'the account to return to its room');
    assert.equal(atDiscord('closed').room, room);
    assert.equal(playingSessions.get('closed').active, true);
  });

  test('an outage, a limit, a ban on the request and a verification keep the account', async () => {
    const answers = {
      down: [() => json(503, { message: 'Service Unavailable' }), 'connection-failed'],
      limited: [() => json(429, { message: 'You are being rate limited.', retry_after: 0.1 }, { 'retry-after': '1' }), 'rate-limited'],
      locked: [() => json(403, { message: 'You need to verify your account in order to perform this action.', code: 40002 }), 'connection-refused'],
      asked: [() => json(400, { message: 'captcha-required' }), 'verification-required'],
    };
    const names = Object.keys(answers);
    await linkNew(...names);
    const linkedAt = new Map(names.map((name) => [name, clients.get(name).savedAt]));
    const since = Date.now();
    for (const name of names) {
      clients.get(name).client.destroy();
      clients.delete(name);
    }
    discord.answers.push(({ user }) => answers[user]?.[0]());
    await Promise.all(names.map(async (name) => {
      assert.equal((await link(name)).success, false, name);
      assert.equal(isSaved(name), true, name);
      const { credentialState, lastLoginAt, lastAttemptAt } = (await shown(name)).health;
      assert.equal(credentialState, answers[name][1], name);
      assert.equal(lastLoginAt, linkedAt.get(name), 'since when it does not work');
      assert.ok(lastAttemptAt >= since, 'and when it was tried last');
      server.removeAccountsOfRefusedToken(discord.users.get(name).token); // or the later tests would try it again
    }));
  });
});

// These concern every account or the start of the server, so they run one after another.
describe('the whole server', () => {
  /** As when the process stops. The rooms and the Playing setups stay: a start reads them from their files first. */
  function shutDown() {
    for (const task of [...rotations.values(), ...stateCycles.values()]) { task.active = false; clearTimeout(task.timer); }
    for (const { client } of [...clients.values()]) { client.removeAllListeners(); client.destroy(); }
    for (const kept of [clients, rotations, stateCycles]) kept.clear();
  }
  async function only(...names) {
    for (const [name, { client }] of [...clients]) { killToken(client.user.username); closeWith4004(name); }
    await until(() => !clients.size, 'the accounts of the test before to be removed');
    await linkNew(...names);
  }

  test('the dead token of an account that is offline removes it when it is tried again', async () => {
    await only('asleep', 'pasted');
    for (const name of ['asleep', 'pasted']) closeWith4004(name); // the tokens are still good
    await until(async () => (await shown('asleep')).status === 'offline' && (await shown('pasted')).status === 'offline', 'both to go offline');
    const { token } = discord.users.get('pasted');
    killToken('asleep');
    killToken('pasted');
    const { success, error } = await post('/api/discord/connect', { name: 'any name', token });
    assert.equal(success, false);
    assert.match(error, /رفض Discord التوكن.*pasted$/, 'the answer names the account that was removed');
    assert.equal(await shown('pasted'), undefined);
    assert.equal(await shown('any name'), undefined);

    await server.retryOfflineAccounts();
    assert.equal(await shown('asleep'), undefined);
    assert.equal(isSaved('asleep') || isSaved('pasted'), false);
  });

  test('the image rotation goes on without a removed account, and ends with the last one', async () => {
    await only('image-a', 'image-b');
    await post('/api/profile/media/upload', { kind: 'avatar', files: [{ name: '1.png', dataUrl: PIXEL }] });
    const rotation = async () => (await get('/api/profile/status')).rotation;
    await post('/api/profile/rotation/start', { accounts: ['image-a', 'image-b'], intervalMs: HOUR, applyBanner: false });
    await until(async () => (await rotation()).nextAt, 'the first images', 15_000);
    killToken('image-a');
    closeWith4004('image-a');
    await removed('image-a');
    assert.deepEqual([(await rotation()).active, (await rotation()).accounts], [true, ['image-b']]);
    killToken('image-b');
    closeWith4004('image-b');
    await removed('image-b');
    const { active, accounts, nextAt } = await rotation();
    assert.deepEqual([active, accounts, nextAt], [false, [], null]);
  });

  test('the time command goes on for the others', async () => {
    await only('boss', 'timed');
    await join(['boss'], HUB, LOUNGE);
    const { client } = clients.get('boss');
    await server.startTimedRoomOverride(client, { guild: client.guilds.cache.get(HUB) }, { ok: true, durationMs: HOUR, channelId: MUSIC });
    const timed = async () => (await get('/api/discord/commands')).timedRoom;
    assert.deepEqual((await timed()).accounts, ['boss', 'timed']);
    killToken('timed');
    closeWith4004('timed');
    await removed('timed');
    assert.deepEqual((await timed()).accounts, ['boss']);
    assert.equal(atDiscord('boss').room, MUSIC);
    await server.finishTimedRoomOverride('test');
    assert.equal(atDiscord('boss').room, LOUNGE);
  });

  test('a start removes the accounts whose tokens died meanwhile, and keeps the tasks of the others', async () => {
    await only('alive', 'dead', 'dead-too');
    await startPlaying('alive', 'dead');
    const both = await startRotation('alive', 'dead');
    const alone = await startRotation('dead-too');
    server.persistAutomationTasks();
    shutDown();
    killToken('dead');
    killToken('dead-too');

    await server.restoreStartupState();
    assert.deepEqual([...clients.keys()], ['alive']);
    assert.deepEqual((await snapshot()).clients.map(({ name }) => name).filter((name) => /alive|dead/.test(name)), ['alive']);
    assert.deepEqual([...rotations.values()].map(({ id, accounts }) => [id, accounts]), [[both.id, ['alive']]], 'the task of the dead account alone is over');
    assert.notEqual(alone.id, both.id);
    for (const file of ['accounts.json', 'automation-tasks.json', 'playing-sessions.json', 'voice-sessions.json']) assert.doesNotMatch(dataFile(file), /dead/, file);
    await until(() => atDiscord('alive'), 'the account to return to its room');
    await nextStep(rotations.get(both.id));
    assert.equal(rotations.get(both.id).accountStatus.alive.ok, true);
  });

  test('a removed account does not come back from the copy of an older file', async () => {
    await only('kept', 'dropped');
    const rotation = await startRotation('kept');
    const copies = { 'accounts.enc': 'accounts (1).enc', 'automation-tasks.json': 'automation-tasks (1).json' };
    for (const [name, copy] of Object.entries(copies)) {
      fs.copyFileSync(path.join(app.DATA_DIR, name), path.join(app.DATA_DIR, copy));
      fs.utimesSync(path.join(app.DATA_DIR, copy), new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
    }
    rotation.intervalMs = 2 * HOUR;
    server.persistAutomationTasks();
    assert.equal(server.loadAutomationTasks().rotations.find(({ id }) => id === rotation.id).intervalMs, 2 * HOUR, 'the newer file counts');

    shutDown();
    await server.restoreStartupState();
    assert.deepEqual([...clients.keys()].sort(), ['dropped', 'kept'], 'what only the copy knows is loaded once');
    const files = fs.readdirSync(app.DATA_DIR);
    for (const copy of Object.values(copies)) assert.equal(files.includes(copy), false, copy);
    const [folder] = files.filter((name) => name.startsWith('.merged-copies-'));
    assert.deepEqual(fs.readdirSync(path.join(app.DATA_DIR, folder)).sort(), Object.values(copies).sort(), 'nothing is deleted');

    killToken('dropped');
    closeWith4004('dropped');
    await removed('dropped');
    shutDown();
    await server.restoreStartupState();
    assert.deepEqual([...clients.keys()], ['kept']);
    assert.equal(rotations.get(rotation.id).intervalMs, 2 * HOUR);
  });
});
