'use strict';
// Whole workflows against a simulated Discord (see helpers/fake-discord.js):
// the real server, its API and the real login library. Every test uses its own
// accounts, so the tests run side by side.
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const { FakeDiscord, discord, server, get, post, connect, atDiscord, join, setState, nextStep, sleep, until, eventsOf } = app;
const { HUB, FRIENDS, OWLS, LOUNGE, GAMING, MUSIC, DUO, STAFF, CHAT, MAJLIS } = app.places;
const { clients, playingSessions, rotations, stateCycles, voiceSessions } = server;

const voiceRequestsOf = (name) => discord.voiceRequests.filter((request) => request.user === name);
const requestsOf = (name, method) => discord.requests.filter((request) => request.user === name && (!method || request.method === method));

before(app.start);
after(app.stop);

describe('workflows with a simulated Discord', { concurrency: 32 }, () => {
  test('entering a room applies mute and deafen without the voice socket Discord refuses', async () => {
    connect('join');
    assert.equal((await join(['join'], HUB, LOUNGE, { selfDeaf: true }))[0].ok, true);
    assert.deepEqual(atDiscord('join'), { room: LOUNGE, mute: false, deaf: true });
    await join(['join'], HUB, GAMING, { selfMute: true, selfDeaf: false });
    assert.deepEqual(atDiscord('join'), { room: GAMING, mute: true, deaf: false });
    const [same] = await join(['join'], HUB, GAMING, { selfDeaf: true });
    assert.equal(same.stateUpdated, true, 'the same room with other flags is a change too');
    assert.deepEqual(atDiscord('join'), { room: GAMING, mute: false, deaf: true });
    assert.equal(voiceRequestsOf('join').length, 3, 'one request per change');
    assert.equal(discord.voiceSockets, 0);
  });

  test('a move between servers leaves first when Discord drops the direct jump', async () => {
    connect('traveller');
    await join(['traveller'], HUB, LOUNGE);
    await join(['traveller'], FRIENDS, MAJLIS);
    assert.equal(atDiscord('traveller').room, MAJLIS);
    assert.deepEqual([...voiceSessions.values()].filter(({ name }) => name === 'traveller').map(({ guildId }) => guildId), [FRIENDS]);
    discord.users.get('traveller').refuseServerJump = true;
    const [result] = await join(['traveller'], HUB, MUSIC);
    assert.equal(result.ok, true, result.error);
    assert.equal(atDiscord('traveller').room, MUSIC);
  });

  test('leaving needs no server, and a removed account is not shown in its old room', async () => {
    connect('leaver', 'removed');
    await join(['leaver'], FRIENDS, MAJLIS);
    assert.equal((await post('/api/voice/leave', { accounts: ['leaver'] })).results[0].ok, true);
    assert.equal(atDiscord('leaver'), null);

    await join(['removed'], HUB, LOUNGE);
    discord.setVoice(discord.users.get('removed').id, null);
    const savedRoom = () => JSON.stringify([...voiceSessions.values()].filter(({ name }) => name === 'removed'));
    const saved = savedRoom();
    const { clients: shown } = await get('/api/discord/clients');
    assert.equal(shown.find(({ name }) => name === 'removed').voice?.channelId ?? null, null);
    await get('/api/voice/sessions');
    await get('/api/dashboard/snapshot');
    assert.equal(savedRoom(), saved, 'reading the dashboard must not change saved rooms');
  });

  test('an account returns to its room after Discord starts a new Gateway session, and connects only once', async () => {
    const user = discord.addUser('returning', { guilds: [HUB] });
    assert.equal((await post('/api/discord/connect', { name: 'returning', token: user.token })).success, true);
    await join(['returning'], HUB, LOUNGE, { selfDeaf: true });
    discord.identify(clients.get('returning').client, user);
    assert.equal(atDiscord('returning'), null, 'the new session starts outside every room');
    await until(() => atDiscord('returning'), 'the account to return');
    assert.deepEqual(atDiscord('returning'), { room: LOUNGE, mute: false, deaf: true });

    // The same Discord user through another token would fight over the room.
    const twin = discord.addUser('twin', { guilds: [HUB] });
    twin.id = user.id;
    const second = await post('/api/discord/connect', { name: 'twin', token: twin.token });
    assert.equal(second.success, false);
    assert.match(second.error, /returning/);
    assert.equal(clients.has('twin'), false);
    assert.equal(atDiscord('returning').room, LOUNGE);
  });

  test('an account whose token was refused continues with a new one: name, room, tasks and Playing setup', async () => {
    connect('steady');
    const user = discord.addUser('renewed', { guilds: [HUB] });
    // As at Discord, a token starts with the id of its user.
    const tokenOf = (part) => `${Buffer.from(user.id).toString('base64')}.${part}.x`;
    const shown = async () => (await get('/api/dashboard/snapshot')).clients.filter(({ name, id }) => name === 'My account' || id === user.id || name.startsWith('renewed'));
    user.token = tokenOf('old');
    assert.equal((await post('/api/discord/connect', { name: 'My account', token: user.token })).success, true);
    await post('/api/playing/save', { account: 'My account', guildId: HUB, channelId: CHAT, steps: [{ button: 'Not there' }], intervalMs: 60_000 });
    await post('/api/playing/start', { accounts: ['My account'] });
    const { id } = await post('/api/voice/rotation/start', { accounts: ['My account', 'steady'], guildId: HUB, channelIds: [LOUNGE, GAMING], intervalMs: 3_600_000 });
    const task = rotations.get(id);
    await until(() => !task.running && atDiscord('renewed') && atDiscord('steady'), 'the first step');
    await setState(['My account'], { selfDeaf: true });
    const before = atDiscord('renewed');

    const { client } = clients.get('My account');
    user.token = tokenOf('new');
    client.emit('shardDisconnect', { code: 4004 }, 0);
    const [offline] = await shown();
    assert.equal(offline.health.credentialState, 'reauth-required');
    assert.doesNotMatch(offline.health.lastError, /redacted/);
    assert.equal(offline.voice, null);
    assert.equal(atDiscord('renewed'), null);
    await nextStep(task);
    assert.equal(task.accountStatus['My account'].error, 'Account is not connected');
    assert.equal(task.accountStatus.steady.ok, true, 'the others go on');

    assert.equal((await post('/api/discord/connect', { token: user.token })).name, 'My account');
    assert.deepEqual((await shown()).map((shownClient) => [shownClient.name, shownClient.id]), [['My account', user.id]], 'one entry, connected again');
    const [saved] = server.loadAccounts().filter(({ name }) => name === 'My account');
    assert.equal(saved.token, user.token);
    await until(() => atDiscord('renewed'), 'the account to return to its room');
    assert.deepEqual(atDiscord('renewed'), before);
    assert.equal(playingSessions.get('My account')?.active, true);
    await nextStep(task);
    assert.equal(task.lastResults.every(({ ok }) => ok), true);
    assert.notEqual(atDiscord('renewed').room, before.room, 'its rotation continues');
  });

  test('an offline account is not listed twice when it is linked again, and a wrong token does not touch it', async () => {
    const user = discord.addUser('sleeper', { guilds: [HUB] });
    const shown = async () => (await get('/api/dashboard/snapshot')).clients.filter(({ name }) => /sleeper|Night account/.test(name));
    await post('/api/discord/connect', { name: 'Night account', token: user.token });
    clients.get('Night account').client.destroy();
    clients.delete('Night account'); // as after a restart during which Discord could not be reached

    assert.equal((await post('/api/discord/connect', { name: 'Night account', token: 'not.the.token' })).success, false);
    assert.equal((await shown())[0].health.credentialState, null, 'only its own token can be refused');

    assert.equal((await post('/api/discord/connect', { token: user.token })).name, 'Night account');
    assert.deepEqual((await shown()).map(({ name, id }) => [name, id]), [['Night account', user.id]]);

    clients.get('Night account').client.destroy();
    clients.delete('Night account');
    assert.equal((await post('/api/discord/connect', { name: 'Day account', token: user.token })).name, 'Day account', 'a new name is used');
    assert.deepEqual(await shown(), []);
  });

  test('an account that could not connect during an outage is tried again and returns to its room', async () => {
    const user = discord.addUser('outage', { guilds: [HUB] });
    let down = false;
    discord.answers.push((request) => (down && request.user === 'outage' ? FakeDiscord.json(503, { message: 'Service Unavailable' }) : undefined));
    await post('/api/discord/connect', { name: 'outage', token: user.token });
    await join(['outage'], HUB, LOUNGE, { selfMute: true });
    clients.get('outage').client.destroy();
    clients.delete('outage');
    discord.setVoice(user.id, null);

    down = true;
    assert.equal((await post('/api/discord/connect', { name: 'outage', token: user.token })).success, false);
    assert.equal(clients.has('outage'), false);
    down = false;
    await server.retryOfflineAccounts();
    await until(() => atDiscord('outage'), 'the account to return to its room');
    assert.deepEqual(atDiscord('outage'), { room: LOUNGE, mute: true, deaf: false });
  });

  test('a room chosen by hand holds until the next step of the rotation', async () => {
    connect('rotating');
    const { id } = await post('/api/voice/rotation/start', { accounts: ['rotating'], guildId: HUB, channelIds: [LOUNGE, GAMING], intervalMs: 'abc' });
    const task = rotations.get(id);
    await until(() => atDiscord('rotating') && !task.running, 'the first room');
    assert.equal(task.intervalMs, 60_000, 'an unusable interval must not start a tight loop');

    const [left] = (await post('/api/voice/leave', { accounts: ['rotating'] })).results;
    assert.ok(left.rotationNextAt > Date.now(), 'the result says when the rotation continues');
    for (let i = 0; i < 4; i += 1) await server.watchdogRotation(task, 'rotating');
    assert.equal(atDiscord('rotating'), null, 'the watchdog must not undo a manual leave');

    await join(['rotating'], HUB, MUSIC);
    for (let i = 0; i < 4; i += 1) await server.watchdogRotation(task, 'rotating');
    assert.equal(atDiscord('rotating').room, MUSIC);
    assert.equal((await setState(['rotating'], { selfMute: true }))[0].ok, true, 'a rotating account can be muted');

    await nextStep(task);
    assert.ok([LOUNGE, GAMING].includes(atDiscord('rotating').room), 'the next step continues the rotation');
    assert.equal(atDiscord('rotating').mute, true, 'changing the room keeps the mute');
    discord.setVoice(discord.users.get('rotating').id, null);
    for (let i = 0; i < 4 && !atDiscord('rotating'); i += 1) await server.watchdogRotation(task, 'rotating');
    assert.ok(atDiscord('rotating'), 'without a manual change the watchdog repairs the room');
  });

  test('a state cycle gives every account one state per step, and tasks announce their end', async () => {
    connect('cycle-a', 'cycle-b');
    await join(['cycle-a', 'cycle-b'], HUB, GAMING);
    const started = await post('/api/voice/state-cycle/start', { accounts: ['cycle-a', 'cycle-b'], guildId: HUB, states: [{ selfMute: true }, { selfDeaf: true }], intervalMs: 600_000 });
    const task = stateCycles.get(started.id);
    await until(() => !task.running && task.stateHistory?.['cycle-b'], 'the first state');
    const before = ['cycle-a', 'cycle-b'].map((name) => voiceRequestsOf(name).length);
    await nextStep(task);
    for (const [index, name] of ['cycle-a', 'cycle-b'].entries()) {
      assert.equal(voiceRequestsOf(name).length, before[index] + 1, `${name} must change once per step`);
      assert.equal(atDiscord(name).mute !== atDiscord(name).deaf, true, `${name} must have exactly one state`);
    }

    // The account can only be in one server at a time.
    const elsewhere = await post('/api/voice/rotation/start', { accounts: ['cycle-a'], guildId: OWLS, channelIds: ['700000000000000031', '700000000000000032'], intervalMs: 60_000 });
    assert.equal(elsewhere.status, 409);

    assert.equal((await post('/api/voice/state-cycle/stop', { id: started.id })).success, true);
    assert.deepEqual(eventsOf('task.stopped').filter((event) => event.id === started.id).map(({ taskType }) => taskType), ['cycle']);
    assert.equal((await post('/api/voice/state-cycle/stop', { id: started.id })).status, 404);
  });

  test('the target list names the reason for every account that cannot enter', async () => {
    connect('guest', 'occupant');
    await join(['occupant'], HUB, DUO);
    const reasonFor = async (channelId, account) => (await get(`/api/voice/target-accounts?guildId=${HUB}&channelId=${channelId}`)).accounts.find(({ name }) => name === account);
    assert.match((await reasonFor(STAFF, 'guest')).reason, /صلاحية/);
    assert.match((await reasonFor(DUO, 'guest')).reason, /ممتلئ/);
    assert.equal((await reasonFor(DUO, 'occupant')).available, true);
    assert.equal((await reasonFor(LOUNGE, 'guest')).available, true);
  });

  test('server tags are the real ones, with their badge, and unread servers are reported', async () => {
    connect('tag-a');
    discord.addUser('tag-b', { guilds: [HUB, FRIENDS] });
    connect('tag-b');
    // Discord does not answer for one of the servers at first.
    let failures = 1;
    discord.answers.push(({ endpoint }) => (endpoint === `/guilds/${OWLS}/profile` && failures-- > 0 ? FakeDiscord.json(500, { message: 'Internal error' }) : undefined));
    const first = await post('/api/profile/tags/shared', { accounts: ['tag-a', 'tag-b'] });
    assert.deepEqual(first.sharedTags.map(({ tag, badgeUrl }) => [tag, badgeUrl]), [['FLCN', `https://cdn.discordapp.com/guild-tag-badges/${HUB}/a1b2c3.png?size=32`]]);
    assert.deepEqual(first.unresolved.map(({ guildName }) => guildName), ['Night Owls']);
    const second = await post('/api/profile/tags/shared', { accounts: ['tag-a', 'tag-b'] });
    assert.deepEqual(second.otherTags.map(({ tag, members }) => [tag, members]), [['OWL', ['tag-a']]], 'a failed lookup must not be remembered or replaced by a made-up tag');
  });

  test('a tag counts as set only when Discord shows it on the account', async () => {
    connect('tag-c');
    discord.addUser('tag-d', { guilds: [HUB] });
    connect('tag-d');
    const apply = async (body) => (await post('/api/profile/tags/apply', body)).results;
    let limited = 1;
    discord.answers.push(({ endpoint, user }) => (user === 'tag-c' && endpoint === '/users/@me/clan' && limited-- > 0 ? FakeDiscord.json(429, { message: 'You are being rate limited.', retry_after: 0.6 }, { 'retry-after': '1' }) : undefined));
    const [waited] = await apply({ accounts: ['tag-c'], guildId: HUB });
    assert.equal(waited.ok, true, 'a short wait asked for by Discord is not a failure');
    assert.equal(waited.primaryGuild.tag, 'FLCN');
    assert.equal(requestsOf('tag-c', 'PUT').length, 2);

    const [outsider] = await apply({ accounts: ['tag-d'], guildId: OWLS });
    assert.equal(outsider.notMember, true);
    assert.equal(requestsOf('tag-d', 'PUT').length, 0);

    discord.answers.push(({ endpoint, user, method }) => (user === 'tag-d' && method === 'PUT' && endpoint === '/users/@me/clan' ? FakeDiscord.json(200, { id: '1', primary_guild: { identity_enabled: null, identity_guild_id: null } }) : undefined));
    const [ignored] = await apply({ accounts: ['tag-d'], guildId: HUB });
    assert.equal(ignored.ok, false, 'an accepted request without effect is not a success');
    assert.deepEqual((await apply({ accounts: ['tag-c'], enabled: false })).map(({ ok, primaryGuild }) => [ok, primaryGuild]), [[true, null]]);
  });

  test('Playing scans once per interval but reacts to a wanted button at once', async () => {
    connect('player', 'player-2');
    const messages = new Map();
    const clicks = [];
    let scans = 0;
    for (const name of ['player', 'player-2']) clients.get(name).client.channels.cache.get(CHAT).messages.fetch = async () => { if (name === 'player') scans += 1; return messages; };
    const send = (id, label) => {
      const message = { id, channelId: CHAT, createdTimestamp: Date.now(), client: {}, clickButton: async (button) => { clicks.push(button); }, components: [{ components: [{ type: 2, customId: `button-${id}`, label }] }] };
      messages.set(id, message);
      return server.wakePlaying('player', message);
    };
    await post('/api/playing/save', { account: 'player', guildId: HUB, channelId: CHAT, steps: [{ button: 'Join' }], intervalMs: 60_000 });
    await post('/api/playing/start', { accounts: ['player'] });
    await until(() => scans === 1 && playingSessions.get('player').status === 'waiting', 'the first scan');
    assert.equal(send('1', 'Leave'), false);
    await sleep(400);
    assert.equal(scans, 1, 'no scan before the interval or a wanted button');
    assert.equal(send('2', 'Join'), true);
    await until(() => clicks.length === 1, 'the click', 1000);
    assert.deepEqual(clicks, ['button-2']);
    await until(() => !playingSessions.get('player').running, 'the end of the step');
    assert.ok(playingSessions.get('player').nextAt - Date.now() > 50_000, 'the next scan waits for the interval');

    assert.equal((await post('/api/playing/add-accounts', { sourceAccount: 'player', accounts: ['player-2'] })).added, 1);
    await until(() => clicks.length === 2, 'the added account to press the same button itself', 1500);
  });

  test('profile images: a long interval waits, and stop ends the running batch', async () => {
    connect('image-a', 'image-b');
    const changes = () => requestsOf('image-a', 'PATCH').length + requestsOf('image-b', 'PATCH').length;
    const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await post('/api/profile/media/upload', { kind: 'avatar', files: ['1.png', '2.png', '3.png'].map((name) => ({ name, dataUrl: pixel })) });
    const rotation = async () => (await get('/api/profile/status')).rotation;

    await post('/api/profile/rotation/start', { accounts: ['image-a'], intervalMs: 30 * 24 * 60 * 60 * 1000, applyBanner: false });
    await until(async () => (await rotation()).lastResults.length === 1, 'the first image');
    await sleep(500);
    assert.equal(changes(), 1, 'an interval longer than a timer can hold must not run at once');
    assert.ok((await rotation()).nextAt - Date.now() > 29 * 24 * 60 * 60 * 1000);

    await post('/api/profile/rotation/run-now', { accounts: ['image-a'], orderMode: 'random', applyBanner: false });
    assert.equal((await rotation()).orderMode, 'sequential', 'a single random run does not change the saved order');

    await post('/api/profile/rotation/start', { accounts: ['image-a', 'image-b'], intervalMs: 600_000, applyBanner: false });
    await until(() => changes() === 3, 'the first account of the batch');
    const { snapshot } = await post('/api/profile/rotation/stop');
    assert.equal(snapshot.rotation.active, false);
    await until(async () => !(await rotation()).running, 'the batch to end');
    assert.equal(changes(), 3, 'stop must also stop the accounts that were still waiting');
    assert.equal((await rotation()).nextAt, null);
  });

  test('the API answers every request as JSON', async () => {
    const raw = async (url, body) => { const response = await fetch(app.url(url), { method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1' }, body }); return [response.status, (await response.json()).success]; };
    assert.deepEqual(await raw('/api/voice/join', '{"accounts":'), [400, false]);
    assert.deepEqual(await raw('/api/voice/join', JSON.stringify({ text: 'x'.repeat(2e6) })), [413, false]);
    assert.deepEqual(await raw('/api/profile/media/upload', JSON.stringify({ kind: 'avatar', files: [], text: 'x'.repeat(2e6) })), [400, false], 'uploads may be larger');
    assert.equal((await get('/api/unknown')).status, 404);
    fs.appendFileSync(path.join(app.DATA_DIR, 'media-events.log'), '{"event":"cut off\n{"event":"last"}\n');
    const { success, logs } = await get('/api/voice/media-logs');
    assert.equal(success, true, 'one damaged line must not hide the log');
    assert.ok(logs.some(({ event }) => event === 'last'));
  });
});
