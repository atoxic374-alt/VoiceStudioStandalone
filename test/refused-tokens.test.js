'use strict';
// Whatever Discord refuses, nothing happens to the account because of it. A refused
// request only fails. An account that Discord does not let in with its token any more
// stays saved and offline, with its room, tasks and settings, until it gets a new token.
process.env.Limit = '100'; // accounts, read when the server starts
process.env.BACKUP_PASSWORD = 'Test-Refused-1'; // the page asks for it before it removes accounts
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const { FakeDiscord, discord, server, get, post, atDiscord, join, nextStep, sleep, until, eventsOf } = app;
const { HUB, FRIENDS, OWLS, LOUNGE, GAMING, MUSIC, CHAT } = app.places;
const { clients, playingSessions, rotations, stateCycles, voiceSessions } = server;

const HOUR = 3_600_000;
const { json } = FakeDiscord;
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
/** The accounts whose token Discord does not accept any more. */
const refusing = new Set();
discord.answers.push(({ user }) => (refusing.has(user) ? json(401, { message: '401: Unauthorized', code: 0 }) : undefined));
const requestsOf = (name) => discord.requests.filter(({ user }) => user === name).length;
/** As the library does it: only the shard is closed then, `client.ws.status` stays "ready". */
function closeWith4004(name) {
  const { client } = clients.get(name);
  client.ws.shards.get(0).status = 5;
  client.emit('shardDisconnect', { code: 4004 }, 0);
}
/** As the page does it, after its password. */
async function removeAccounts(...accounts) {
  const send = (address, body, cookie = '') => fetch(app.url(address), { method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1', cookie }, body: JSON.stringify(body) });
  const opened = await send('/api/accounts/removal/open', { password: process.env.BACKUP_PASSWORD });
  const { results } = await (await send('/api/accounts/removal', { accounts }, opened.headers.get('set-cookie').split(';')[0])).json();
  assert.deepEqual(results.filter(({ ok }) => !ok), []);
}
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

before(app.start);
after(app.stop);

describe('accounts and their tokens', { concurrency: 32 }, () => {
  test('an account that Discord does not let in any more stays, offline, with everything that is kept for it', async () => {
    await linkNew('ended', 'stays');
    const rotation = await startRotation('ended', 'stays');
    const { id: cycleId } = await post('/api/voice/state-cycle/start', { accounts: ['ended'], guildId: HUB, states: [{ selfMute: true }, { selfDeaf: true }], intervalMs: HOUR });
    await until(() => !stateCycles.get(cycleId).running, 'the first state');
    await post('/api/playing/save', { account: 'ended', guildId: HUB, channelId: CHAT, steps: [{ button: 'Not there' }], intervalMs: 60_000 });

    refusing.add('ended');
    const before = requestsOf('ended');
    closeWith4004('ended');
    assert.equal(clients.has('ended'), false, 'offline at once');
    await sleep(100);
    assert.equal(requestsOf('ended'), before, 'and Discord is asked nothing because of it');
    assert.equal(atDiscord('ended'), null, 'its connection is closed');

    const { health } = await shown('ended');
    assert.deepEqual([health.credentialState, /لم يعد Discord يقبل توكن هذا الحساب/.test(health.lastError)], ['token-refused', true]);
    assert.equal(isSaved('ended'), true);
    assert.equal([...voiceSessions.values()].some((session) => session.name === 'ended'), true, 'its room');
    assert.deepEqual(rotation.accounts, ['ended', 'stays']);
    assert.deepEqual(stateCycles.get(cycleId).accounts, ['ended']);
    assert.equal(playingSessions.has('ended'), true);
    assert.equal(eventsOf('account.offline').filter((event) => event.name === 'ended').length, 1);
    assert.deepEqual(eventsOf('account.disconnected').filter((event) => event.name === 'ended'), []);

    await nextStep(rotation);
    assert.equal(rotation.accountStatus.stays.ok, true, 'the others go on');
  });

  test('a refused request only fails: it is not sent again, nothing is asked because of it, and the account goes on', async () => {
    await linkNew('works');
    const rotation = await startRotation('works');
    const entry = clients.get('works');
    refusing.add('works');
    const before = requestsOf('works');

    // By the library and by the profile, as it happened on the server.
    await assert.rejects(entry.client.fetchInvite('anything'), { httpStatus: 401 });
    assert.equal((await post('/api/profile/tags/apply', { accounts: ['works'], guildId: HUB })).results[0].ok, false);
    entry.client.emit('error', Object.assign(new Error('401: Unauthorized'), { status: 401 }));
    await sleep(100);
    assert.equal(requestsOf('works'), before + 2);

    assert.equal(clients.get('works'), entry, 'the same connection');
    assert.equal(isSaved('works'), true);
    assert.equal((await shown('works')).health.credentialState, null);
    assert.deepEqual(eventsOf('account.disconnected').concat(eventsOf('account.offline')).filter((event) => event.name === 'works'), []);
    await nextStep(rotation);
    assert.equal(rotation.accountStatus.works.ok, true, 'and it still changes rooms');
  });

  test('Playing, which repeats its requests by itself, waits a few minutes after a refusal', async () => {
    await linkNew('plays');
    refusing.add('plays');
    const before = requestsOf('plays');
    await startPlaying('plays');
    const session = playingSessions.get('plays');
    await until(() => session.lastResult && !session.running, 'the first try');
    assert.deepEqual([session.active, session.lastResult.error], [true, '401: Unauthorized']);
    assert.ok(session.nextAt - Date.now() > 4 * 60_000, 'its interval is one minute');
    assert.equal(requestsOf('plays'), before + 1);
    assert.equal(clients.has('plays'), true);

    // Whoever starts it again does not wait.
    refusing.delete('plays');
    await post('/api/playing/stop', { accounts: ['plays'] });
    await post('/api/playing/start', { accounts: ['plays'] });
    await until(() => /^Waiting for any configured button$/.test(session.lastResult?.error), 'the next try');
  });

  test('a new token takes the place of a refused one while the account is still connected', async () => {
    const user = discord.addUser('swapped', { guilds: [HUB] });
    const tokenOf = (part) => `${Buffer.from(user.id).toString('base64')}.${part}.x`;
    user.token = tokenOf('old');
    assert.equal((await post('/api/discord/connect', { name: 'Kept name', token: tokenOf('old') })).success, true);
    await startPlaying('Kept name');
    const rotation = await startRotation('Kept name');
    const { room } = atDiscord('swapped');

    // While Discord accepts the first token, a second one is a mistake.
    const early = await post('/api/discord/connect', { token: tokenOf('new') });
    assert.deepEqual([early.success, /متصل مسبقًا/.test(early.error)], [false, true]);

    for (const [name, part] of [['', 'new'], ['Kept name', 'newer']]) {
      user.token = tokenOf(part); // from now on Discord refuses the one before it
      const current = clients.get('Kept name');
      const answer = await post('/api/discord/connect', { name, token: tokenOf(part) });
      assert.deepEqual([answer.success, answer.name], [true, 'Kept name'], answer.error);
      assert.notEqual(clients.get('Kept name'), current);
      assert.equal(server.loadAccounts().filter(({ name: saved }) => saved === 'Kept name').map(({ token }) => token).join(), tokenOf(part));
      assert.equal((await snapshot()).clients.filter(({ id }) => id === user.id).length, 1, 'one entry');
      await until(() => atDiscord('swapped')?.room === room, 'the account to return to its room');
      assert.deepEqual(rotation.accounts, ['Kept name']);
      assert.equal(playingSessions.get('Kept name').active, true);
      assert.equal((await shown('Kept name')).health.credentialState, null);
    }
    await nextStep(rotation);
    assert.equal(rotation.accountStatus['Kept name'].ok, true);
  });

  test('a lost connection that comes back goes on, also while requests are refused', async () => {
    await linkNew('blips');
    const entry = clients.get('blips');
    refusing.add('blips');
    entry.client.ws.shards.get(0).status = 5;
    entry.client.emit('shardReconnecting', 0);
    await assert.rejects(entry.client.fetchInvite('anything'), { httpStatus: 401 });
    await sleep(100);
    entry.client.ws.shards.get(0).status = 0;
    entry.client.emit('shardResume', 0, 0);
    assert.equal(clients.get('blips'), entry);
    assert.equal(isSaved('blips'), true);
  });

  test('a mistyped token says nothing about the saved account that it resembles', async () => {
    await linkNew('Typed');
    clients.get('Typed').client.emit('sessionUnreadable'); // offline, but not because of its token
    assert.equal((await shown('Typed')).health.credentialState, 'connection-failed');
    const { token } = discord.users.get('Typed');
    const { success, error } = await post('/api/discord/connect', { token: token.toUpperCase() });
    assert.deepEqual([success, error], [false, 'رفض Discord التوكن أو أُبطل']);
    assert.equal((await shown('Typed')).health.credentialState, 'connection-failed');
    assert.equal(server.loadAccounts().find(({ name }) => name === 'Typed').token, token);
    assert.equal((await link('Typed')).success, true);
  });

  test('refused tokens do not stop the others from joining a server', async () => {
    discord.addInvite('owls', OWLS);
    const names = ['refused-first', 'joins-a', 'ends-waiting', 'joins-b'];
    await linkNew(...names);
    refusing.add('refused-first'); // this one would look the invite up for all
    const { success, error } = await post('/api/ts/join-server-bulk', { inviteUrl: 'https://discord.gg/owls', accounts: names, cooldownSeconds: 0, background: true });
    assert.equal(success, true, error);
    closeWith4004('ends-waiting');
    const joins = () => get('/api/ts/joins');
    await until(async () => !(await joins()).run.active, 'the end of the run', 15_000);
    assert.deepEqual((await joins()).processes.map(({ account, status }) => [account, status]), [['refused-first', 'failed'], ['joins-a', 'done'], ['ends-waiting', 'failed'], ['joins-b', 'done']]);
    assert.equal(clients.has('refused-first'), true, 'nothing else happens to it');
    assert.equal(isSaved('ends-waiting'), true);

    // The same for a check that only asks who is a member.
    discord.addInvite('owls-again', OWLS);
    const checked = await post('/api/ts/check-membership', { inviteUrl: 'https://discord.gg/owls-again', accounts: ['refused-first', 'joins-a'] });
    assert.deepEqual(checked.results?.map(({ name, ok, member }) => [name, ok, member]), [['refused-first', false, undefined], ['joins-a', true, true]], checked.error);
  });

  test('a new token of an offline account continues it, and its old token changes nothing any more', async () => {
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

  test('"reconnect" says why it failed, and brings the account back once Discord accepts its token', async () => {
    await linkNew('closed');
    await startPlaying('closed');
    const rotation = await startRotation('closed');
    const { room } = atDiscord('closed');
    refusing.add('closed');
    closeWith4004('closed');
    const refused = await post('/api/discord/reconnect', { account: 'closed' });
    assert.deepEqual([refused.success, /لم يعد Discord يقبل توكن هذا الحساب/.test(refused.error)], [false, true]);
    assert.equal((await shown('closed')).health.credentialState, 'token-refused');

    refusing.delete('closed');
    assert.equal((await post('/api/discord/reconnect', { account: 'closed' })).success, true);
    await until(() => atDiscord('closed'), 'the account to return to its room');
    assert.equal(atDiscord('closed').room, room);
    assert.deepEqual(rotation.accounts, ['closed']);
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
      await removeAccounts(name); // or the later tests would try it again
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
    const others = [...new Set([...clients.keys(), ...server.loadAccounts().map(({ name }) => name)])];
    if (others.length) await removeAccounts(...others);
    refusing.clear();
    await linkNew(...names);
  }

  test('an account with a refused token waits for a new one and is not tried again by itself', async () => {
    await only('refused', 'refused-later', 'unlucky');
    refusing.add('refused');
    closeWith4004('refused');
    for (const name of ['refused-later', 'unlucky']) clients.get(name).client.emit('sessionUnreadable'); // offline for a while
    refusing.add('refused-later');
    const asked = () => ['refused', 'refused-later'].map(requestsOf);
    const before = asked();

    await server.retryOfflineAccounts();
    assert.deepEqual([...clients.keys()], ['unlucky'], 'an account that is offline for another reason comes back');
    assert.deepEqual(asked(), [before[0], before[1] + 1]);
    assert.equal((await shown('refused-later')).health.credentialState, 'token-refused');
    await server.retryOfflineAccounts();
    assert.deepEqual(asked(), [before[0], before[1] + 1]);

    // Its refused token once more, under another name.
    const { success, error } = await post('/api/discord/connect', { name: 'any name', token: discord.users.get('refused').token });
    assert.deepEqual([success, /لم يعد Discord يقبل توكن هذا الحساب/.test(error)], [false, true]);
    assert.equal(await shown('any name'), undefined);
    assert.equal(isSaved('refused'), true);
  });

  test('the time command goes on for the others', async () => {
    await only('boss', 'timed');
    await join(['boss'], HUB, LOUNGE);
    const { client } = clients.get('boss');
    await server.startTimedRoomOverride(client, { guild: client.guilds.cache.get(HUB) }, { ok: true, durationMs: HOUR, channelId: MUSIC });
    const timed = async () => (await get('/api/discord/commands')).timedRoom;
    assert.deepEqual((await timed()).accounts, ['boss', 'timed']);
    closeWith4004('timed');
    assert.equal(atDiscord('boss').room, MUSIC);
    assert.deepEqual((await server.finishTimedRoomOverride('test')).skipped.map((account) => account.name), ['timed']);
    assert.equal(atDiscord('boss').room, LOUNGE);
    assert.equal(isSaved('timed'), true);
  });

  test('a start asks once about each account and keeps the refused ones with their tasks', async () => {
    await only('alive', 'dead', 'dead-too');
    await startPlaying('alive', 'dead');
    const both = await startRotation('alive', 'dead');
    const alone = await startRotation('dead-too');
    server.persistAutomationTasks();
    shutDown();
    const dead = ['dead', 'dead-too'];
    dead.forEach((name) => refusing.add(name));
    const before = dead.map(requestsOf);

    await server.restoreStartupState();
    assert.deepEqual([...clients.keys()], ['alive']);
    assert.deepEqual(dead.map(requestsOf), before.map((count) => count + 1));
    const states = (await snapshot()).clients.map(({ name, health }) => [name, health.credentialState]).filter(([name]) => /alive|dead/.test(name));
    assert.deepEqual(states.sort(), [['alive', null], ['dead', 'token-refused'], ['dead-too', 'token-refused']]);
    assert.deepEqual([...rotations.values()].map(({ id, accounts }) => [id, accounts]), [[both.id, ['alive', 'dead']], [alone.id, ['dead-too']]]);
    assert.equal(playingSessions.get('dead').active, true);
    assert.deepEqual(dead.map(isSaved), [true, true]);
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

    await removeAccounts('dropped');
    shutDown();
    await server.restoreStartupState();
    assert.deepEqual([...clients.keys()], ['kept']);
    assert.equal(rotations.get(rotation.id).intervalMs, 2 * HOUR);
  });
});
