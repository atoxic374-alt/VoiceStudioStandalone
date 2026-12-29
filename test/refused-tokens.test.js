'use strict';
// An account whose token Discord refuses for good is removed at once, with its
// rooms, tasks and settings. Everything else that can go wrong removes nobody, least
// of all an account that is connected: its open Gateway counts more than a 401.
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
/** As the library does it: only the shard is closed then, `client.ws.status` stays "ready". */
function closeWith4004(name) {
  const { client } = clients.get(name);
  client.ws.shards.get(0).status = 5;
  client.emit('shardDisconnect', { code: 4004 }, 0);
}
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

  /** How often the app asked Discord whose token this is. */
  const questions = (name) => discord.requests.filter(({ user, endpoint, method }) => user === name && endpoint === '/users/@me' && method === 'GET').length;
  /** Discord refuses every request of the account, but its Gateway stays open. */
  function refuseRequests(name) {
    discord.answers.push(({ user }) => (user === name && refusing.has(name) ? json(401, { message: '401: Unauthorized', code: 0 }) : undefined));
    refusing.add(name);
  }
  const refusing = new Set();
  /** The 401 was seen and asked about again, and time enough went by to act on it. */
  async function afterTheSecondQuestion(name, before) {
    await until(() => questions(name) > before, 'the second question');
    await sleep(100);
  }

  test('a connected account stays with its room and tasks when Discord refuses its requests again and again', async () => {
    await linkNew('works');
    await startPlaying('works');
    const rotation = await startRotation('works');
    const { client } = clients.get('works');
    const before = questions('works');
    refuseRequests('works');

    // By the library, by the profile and by a command, as it happened on the server.
    await assert.rejects(client.fetchInvite('anything'), { httpStatus: 401 });
    assert.equal((await post('/api/profile/tags/apply', { accounts: ['works'], guildId: HUB })).results[0].ok, false);
    await afterTheSecondQuestion('works', before);
    await assert.rejects(client.fetchInvite('anything'), { httpStatus: 401 });
    await sleep(1200);
    client.emit('error', Object.assign(new Error('401: Unauthorized'), { status: 401 }));
    await sleep(1200);

    assert.equal(clients.get('works')?.client, client, 'the same connection goes on');
    assert.equal(isSaved('works'), true);
    assert.notEqual((await shown('works')).status, 'offline');
    assert.deepEqual(eventsOf('account.disconnected').concat(eventsOf('account.offline')).filter(({ name }) => name === 'works'), []);
    assert.deepEqual(rotation.accounts, ['works']);
    assert.equal(playingSessions.get('works').active, true);
    await nextStep(rotation);
    assert.equal(rotation.accountStatus.works.ok, true, 'and it still changes rooms');

    // Discord also closes the Gateway: now the token is dead.
    closeWith4004('works');
    await removed('works');
  });

  test('a refused token is not sent again and again, and is used again once Discord accepts it', async () => {
    await linkNew('paused');
    const entry = clients.get('paused');
    const sent = () => discord.requests.filter(({ user }) => user === 'paused').length;
    refuseRequests('paused');
    await assert.rejects(entry.client.fetchInvite('anything'), { httpStatus: 401 });
    await until(() => entry.requestsRefusedUntil, 'the refusal to be confirmed');
    assert.equal((await shown('paused')).health.requestsRefused, true, 'the page says so');

    const before = sent();
    for (let attempt = 0; attempt < 20; attempt += 1) await assert.rejects(entry.client.fetchInvite('anything'), { httpStatus: 401 });
    const { ok, error } = (await post('/api/profile/tags/apply', { accounts: ['paused'], guildId: HUB })).results[0];
    assert.deepEqual([ok, /الصق له توكنًا جديدًا/.test(error)], [false, true]);
    assert.equal(sent(), before, 'nothing reached Discord');

    // After the pause one request asks again.
    entry.requestsRefusedUntil = Date.now() - 1;
    await assert.rejects(entry.client.fetchInvite('anything'), { httpStatus: 401 });
    await until(() => entry.requestsRefusedUntil > Date.now(), 'the next pause');
    assert.equal(sent(), before + 2, 'the request and the question about the token');

    entry.requestsRefusedUntil = Date.now() - 1;
    refusing.delete('paused');
    assert.equal((await post('/api/profile/tags/apply', { accounts: ['paused'], guildId: HUB })).results[0].ok, true);
    assert.equal((await shown('paused')).health.requestsRefused, false);
    assert.equal(clients.get('paused'), entry, 'all on the same connection');
  });

  test('a new token continues an account that is still connected with a refused one', async () => {
    const user = discord.addUser('swapped', { guilds: [HUB] });
    const tokenOf = (part) => `${Buffer.from(user.id).toString('base64')}.${part}.x`;
    user.token = tokenOf('old');
    assert.equal((await post('/api/discord/connect', { name: 'Kept name', token: tokenOf('old') })).success, true);
    await startPlaying('Kept name');
    const rotation = await startRotation('Kept name');
    const room = atDiscord('swapped');
    const old = clients.get('Kept name');

    // While Discord accepts the old token, a second one is still a mistake.
    user.token = tokenOf('new');
    const early = await post('/api/discord/connect', { token: tokenOf('new') });
    assert.deepEqual([early.success, /متصل مسبقًا/.test(early.error)], [false, true]);
    await assert.rejects(old.client.fetchInvite('anything'), { httpStatus: 401 });
    await until(() => old.requestsRefusedUntil, 'the refusal to be confirmed');

    for (const [name, part] of [['', 'new'], ['Kept name', 'newer']]) {
      user.token = tokenOf(part);
      const current = clients.get('Kept name');
      current.requestsRefusedUntil ||= Date.now() + 60_000;
      const answer = await post('/api/discord/connect', { name, token: tokenOf(part) });
      assert.deepEqual([answer.success, answer.name], [true, 'Kept name'], answer.error);
      assert.notEqual(clients.get('Kept name'), current);
      assert.equal(server.loadAccounts().filter(({ name: saved }) => saved === 'Kept name').map(({ token }) => token).join(), tokenOf(part));
      assert.equal((await snapshot()).clients.filter(({ id }) => id === user.id).length, 1, 'one entry');
      await until(() => atDiscord('swapped')?.room === room.room, 'the account to return to its room');
      assert.deepEqual(rotation.accounts, ['Kept name']);
      assert.equal(playingSessions.get('Kept name').active, true);
      assert.equal((await shown('Kept name')).health.requestsRefused, false);
    }
    await nextStep(rotation);
    assert.equal(rotation.accountStatus['Kept name'].ok, true);
  });

  test('a lost connection that comes back removes nobody, also while requests are refused', async () => {
    await linkNew('blips');
    const { client } = clients.get('blips');
    const before = questions('blips');
    refuseRequests('blips');
    client.ws.shards.get(0).status = 5;
    client.emit('shardReconnecting', 0);
    await assert.rejects(client.fetchInvite('anything'), { httpStatus: 401 });
    await afterTheSecondQuestion('blips', before);
    client.ws.shards.get(0).status = 0;
    client.emit('shardResume', 0, 0);
    assert.equal(clients.get('blips')?.client, client);
    assert.equal(isSaved('blips'), true);
  });

  test('a Gateway that closes while the refused request is being asked about removes the account', async () => {
    await linkNew('both');
    killToken('both');
    await assert.rejects(clients.get('both').client.fetchInvite('anything'), { httpStatus: 401 });
    closeWith4004('both');
    await removed('both');
  });

  test('a mistyped token does not remove the saved account that it resembles', async () => {
    await linkNew('Typed');
    closeWith4004('Typed'); // the token is still good
    await until(() => !clients.has('Typed'), 'the account to go offline');
    const { token } = discord.users.get('Typed');
    assert.equal((await post('/api/discord/connect', { token: token.toUpperCase() })).success, false);
    assert.equal(isSaved('Typed'), true);
    assert.equal(server.loadAccounts().find(({ name }) => name === 'Typed').token, token);
    assert.equal((await link('Typed')).success, true);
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
    const { success, error } = await post('/api/ts/join-server-bulk', { inviteUrl: 'https://discord.gg/owls', accounts: ['dies-first', 'joins-a', 'dies-waiting', 'joins-b'], cooldownSeconds: 0, background: true });
    assert.equal(success, true, error);
    killToken('dies-waiting');
    closeWith4004('dies-waiting');
    const joins = () => get('/api/ts/joins');
    await until(async () => !(await joins()).run.active, 'the end of the run', 15_000);
    closeWith4004('dies-first'); // Discord closes the Gateway a little later than it refuses requests
    await Promise.all(['dies-first', 'dies-waiting'].map(removed));
    assert.deepEqual((await joins()).processes.map(({ account, status }) => [account, status]), [['joins-a', 'done'], ['joins-b', 'done']]);

    // The same for a check that only asks who is a member.
    discord.addInvite('owls-again', OWLS);
    await linkNew('dies-asking');
    killToken('dies-asking');
    const checked = await post('/api/ts/check-membership', { inviteUrl: 'https://discord.gg/owls-again', accounts: ['dies-asking', 'joins-a'] });
    assert.deepEqual(checked.results?.map(({ name, ok, member }) => [name, ok, member]), [['dies-asking', false, undefined], ['joins-a', true, true]], checked.error);
    closeWith4004('dies-asking');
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
