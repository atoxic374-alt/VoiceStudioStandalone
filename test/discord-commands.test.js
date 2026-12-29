'use strict';
// The commands that are written in Discord (on, off, rot, time, start, stop,
// disconnect), sent as real messages in the simulated Discord.
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const app = require('./helpers/app');
const { discord, server, get, post, atDiscord, join, nextStep, sleep, until, eventsOf } = app;
const { HUB, FRIENDS, LOUNGE, GAMING, MUSIC, DUO, CHAT, CHAT_2, MAJLIS, DIWAN, FRIENDS_CHAT } = app.places;
const { clients, playingSessions, rotations, stateCycles } = server;

const HOUR = 3_600_000;
const MUTE_OR_DEAFEN = [{ selfMute: true }, { selfDeaf: true }];
const CAMERA_OR_STREAM = [{ selfVideo: true }, { selfStream: true }];
const roomOf = (name) => atDiscord(name)?.room ?? null;
const roomsOf = (...names) => names.map(roomOf);
const rotationOf = (name) => [...rotations.values()].find(({ accounts }) => accounts.includes(name));
const cycleOf = (name) => [...stateCycles.values()].find(({ accounts }) => accounts.includes(name));
const settings = async () => get('/api/discord/commands');
/** Links accounts as the dashboard does; only then do they listen to messages. */
async function link(...names) {
  for (const name of names) {
    const { token } = discord.users.get(name) || discord.addUser(name, { guilds: [HUB, FRIENDS] });
    assert.equal((await post('/api/discord/connect', { name, token })).success, true, name);
  }
}

/** Writes a message and returns what became of the command: the result and the reactions. */
async function say(name, text, channelId = CHAT) {
  const message = discord.say(name, text, channelId);
  const { record } = await until(() => eventsOf('command.finished').find((event) => event.record.messageId === message.id), `the end of "${text}"`, 15_000);
  return { ...record, reactions: message.reactions.join('') };
}
async function startRotation(accounts, guildId, channelIds, intervalMs = HOUR) {
  const { id } = await post('/api/voice/rotation/start', { accounts, guildId, channelIds, intervalMs });
  const task = rotations.get(id);
  await until(() => !task.running && accounts.every((name) => channelIds.includes(roomOf(name))), 'the first room of the rotation');
  return task;
}
async function startCycle(accounts, states) {
  const { id } = await post('/api/voice/state-cycle/start', { accounts, guildId: HUB, states, intervalMs: HOUR });
  return stateCycles.get(id);
}

// Cameras and streams of these tests stay in "connecting": nobody answers here.
const openSockets = new Set();
const silentVoiceServer = net.createServer((socket) => { openSockets.add(socket.on('error', () => {})); });
before(async () => {
  await new Promise((resolve) => silentVoiceServer.listen(0, '127.0.0.1', resolve));
  discord.voiceEndpoint = `127.0.0.1:${silentVoiceServer.address().port}`;
  process.env.DISCORD_COMMAND_PREFIX = '!';
  process.env.DISCORD_COMMAND_OWNERS = discord.addUser('boss', { guilds: [HUB] }).id;
  await app.start();
});
after(async () => {
  await app.stop();
  silentVoiceServer.close();
  for (const socket of openSockets) socket.destroy();
});

describe('commands of one account', { concurrency: 32 }, () => {
  test('off leaves the room and on returns to it, without any automation', async () => {
    await link('plain');
    await join(['plain'], HUB, LOUNGE, { selfMute: true });
    assert.equal((await say('plain', '!off')).reactions, '✅');
    assert.equal(atDiscord('plain'), null);
    assert.equal((await say('plain', 'OFF')).ok, true, 'a second off changes nothing');
    assert.deepEqual(server.loadAutomationTasks().roomsBeforeOff.find(({ userId }) => userId === discord.users.get('plain').id)?.channelId, LOUNGE, 'a restart does not forget the room');

    assert.equal((await say('plain', 'on')).reactions, '✅');
    assert.deepEqual(atDiscord('plain'), { room: LOUNGE, mute: true, deaf: false });
    assert.equal((await say('plain', 'on')).ok, true, 'on for an account that is already on');

    await link('newcomer');
    const nothing = await say('newcomer', 'on');
    assert.equal(nothing.reactions, '❌');
    assert.match(nothing.error, /Nothing to turn on/);
  });

  test('on leaves an account where someone put it after off', async () => {
    await link('moved');
    await join(['moved'], HUB, LOUNGE);
    const cycle = await startCycle(['moved'], MUTE_OR_DEAFEN);
    await until(() => !cycle.running, 'the first state');
    await say('moved', 'off');
    await nextStep(cycle);
    assert.equal(atDiscord('moved'), null, 'automation does not bring it back while it is off');
    await join(['moved'], HUB, MUSIC);
    assert.equal((await say('moved', 'on')).ok, true);
    assert.equal(roomOf('moved'), MUSIC);
    assert.deepEqual(cycle.pausedAccounts, []);
  });

  test('on continues the automation of an account that was in no room', async () => {
    await link('roomless');
    const cycle = await startCycle(['roomless'], MUTE_OR_DEAFEN);
    await until(() => !cycle.running, 'the first step');
    assert.equal((await say('roomless', 'off')).ok, true);
    assert.deepEqual(cycle.pausedAccounts, ['roomless']);
    assert.equal((await say('roomless', 'on')).ok, true);
    assert.deepEqual(cycle.pausedAccounts, []);
  });

  test('the page knows who is off and where on brings it, until the account is in a room again', async () => {
    const offOf = async (name) => (await get('/api/dashboard/snapshot')).clients.find((client) => client.name === name).off;
    await link('away');
    await join(['away'], HUB, LOUNGE);
    assert.equal(await offOf('away'), null);
    await say('away', 'off');
    assert.deepEqual(await offOf('away'), { guildId: HUB, guildName: 'Falcon Hub', channelId: LOUNGE, channelName: 'Lounge' });

    await join(['away'], HUB, GAMING);
    assert.equal(await offOf('away'), null);
    await post('/api/voice/leave', { accounts: ['away'] });
    assert.equal(await offOf('away'), null, 'taken out by hand, not by off');
    assert.match((await say('away', 'on')).error, /Nothing to turn on/);
    assert.equal(atDiscord('away'), null);
  });

  test('on brings an account back at once when it was taken out of its rotation', async () => {
    await link('strayed');
    await join(['strayed'], HUB, LOUNGE);
    await say('strayed', 'off');
    const rotation = await startRotation(['strayed'], HUB, [GAMING, MUSIC]);
    await post('/api/voice/leave', { accounts: ['strayed'] });
    assert.equal((await say('strayed', 'on')).reactions, '✅');
    const room = roomOf('strayed');
    assert.ok([GAMING, MUSIC].includes(room), 'a room of the rotation, not the one before off');
    assert.equal((await say('strayed', 'on')).ok, true);
    assert.equal(roomOf('strayed'), room, 'a second on moves nobody');
    assert.ok(rotation.accountNextAt.strayed - Date.now() > HOUR - 60_000);
  });

  test('a command is listed while it is carried out', async (t) => {
  // The pause of 'off' keeps the command running long enough to be seen, so the pauses are on here.
  process.env.STEP_PAUSE_SCALE = '1';
  t.after(() => { process.env.STEP_PAUSE_SCALE = '0'; });
    await link('listed');
    await join(['listed'], HUB, LOUNGE);
    const message = discord.say('listed', 'off', CHAT);
    const { record } = await until(() => eventsOf('command.started').find((event) => event.record.messageId === message.id), 'the start of the command');
    assert.deepEqual([record.account, record.command], ['listed', 'off']);
    const shown = async () => (await settings()).recent.find(({ id }) => id === record.id);
    assert.equal((await shown()).running, true);
    await until(() => eventsOf('command.finished').some((event) => event.record.id === record.id), 'the end of the command');
    assert.deepEqual([(await shown()).running, (await shown()).ok], [false, true]);
  });

  test('off, on and rot do not wait for a camera or stream that is still connecting', async () => {
    await link('camera');
    await join(['camera'], HUB, LOUNGE);
    await startCycle(['camera'], CAMERA_OR_STREAM);
    const connecting = () => until(() => server.mediaStreamers.has('camera'), 'the start of the media', 20_000);
    const quick = async (work) => { const startedAt = Date.now(); const result = await work(); assert.ok(Date.now() - startedAt < 8000, 'it waited for the media'); return result; };
    await connecting();
    assert.equal((await quick(() => say('camera', 'off'))).ok, true);
    assert.equal(atDiscord('camera'), null);
    await sleep(400);
    assert.equal(atDiscord('camera'), null, 'the ended start must not bring the account back');

    assert.equal((await quick(() => say('camera', 'on'))).ok, true);
    assert.equal(roomOf('camera'), LOUNGE);
    await connecting();
    const cycle = cycleOf('camera');
    assert.equal((await quick(() => say('camera', `rot ${GAMING} ${MUSIC}`))).ok, true);
    assert.ok([GAMING, MUSIC].includes(roomOf('camera')));
    assert.notEqual(cycleOf('camera'), cycle, 'rot brings its own state cycle');
    server.removeAccountFromAutomationTasks('camera');
  });

  test('a stopped cycle does not switch the camera on afterwards', async () => {
    await link('stopped');
    await join(['stopped'], HUB, LOUNGE);
    const cycle = await startCycle(['stopped'], CAMERA_OR_STREAM);
    const running = () => server.mediaStreamers.has('stopped');
    await until(running, 'the start of the media', 20_000);
    await post('/api/voice/state-cycle/stop', { id: cycle.id });
    await until(() => !running(), 'the media start to end', 3000);
    await sleep(1500);
    assert.equal(running(), false, 'no further try');
    assert.equal(roomOf('stopped'), LOUNGE, 'the account stays in its room');
  });

  test('rot accepts room mentions, explains a refusal and replaces the rotation before it', async () => {
    await link('rover');
    await join(['rover'], HUB, MUSIC);
    for (const [rooms, reason] of [[LOUNGE, /روم/], [`${LOUNGE} ${MAJLIS}`, new RegExp(MAJLIS)], [`${LOUNGE} ${CHAT}`, new RegExp(CHAT)]]) {
      const refused = await say('rover', `rot ${rooms}`);
      assert.equal(refused.reactions, '❌');
      assert.match(refused.error, reason);
    }
    assert.equal(roomOf('rover'), MUSIC);
    assert.equal(rotationOf('rover'), undefined);

    assert.equal((await say('rover', `!rot <#${LOUNGE}> ${GAMING}`)).ok, true);
    assert.ok([LOUNGE, GAMING].includes(roomOf('rover')));
    const first = rotationOf('rover');
    assert.equal((await say('rover', `rot ${MUSIC} ${GAMING}`)).ok, true);
    assert.notEqual(rotationOf('rover'), first);
    assert.equal([...rotations.values(), ...stateCycles.values()].filter(({ accounts }) => accounts.includes('rover')).length, 2, 'one rotation and one state cycle');
    server.removeAccountFromAutomationTasks('rover'); // only one camera at a time can start in the whole app
  });

  test('nobody else can switch an account off, and other texts are no commands', async () => {
    await link('quiet');
    await join(['quiet'], HUB, LOUNGE);
    discord.addUser('stranger', { guilds: [HUB] });
    const messages = [discord.say('stranger', 'off', CHAT), discord.say('quiet', 'off the record', CHAT)];
    await sleep(1000);
    assert.deepEqual(messages.map(({ reactions }) => reactions), [[], []]);
    assert.equal(roomOf('quiet'), LOUNGE);
  });

  test('disconnect removes only the account that wrote it', async () => {
    await link('retired', 'partner');
    const rotation = await startRotation(['retired', 'partner'], HUB, [LOUNGE, GAMING]);
    await post('/api/playing/save', { account: 'retired', guildId: HUB, channelId: CHAT, steps: [{ button: 'Not there' }], intervalMs: 60_000 });
    await say('retired', 'off');
    assert.equal((await say('retired', 'disconnect')).reactions, '✅');
    assert.equal(clients.has('retired'), false);
    assert.equal(atDiscord('retired'), null);
    assert.deepEqual(rotation.accounts, ['partner']);
    assert.equal(playingSessions.has('retired'), false);
    assert.deepEqual(server.loadAccounts().map(({ name }) => name).filter((name) => ['retired', 'partner'].includes(name)), ['partner']);
    assert.equal(server.loadAutomationTasks().roomsBeforeOff.some(({ userId }) => userId === discord.users.get('retired').id), false);
  });
});

// These commands concern every connected account, so they run one after another.
describe('commands for all accounts', () => {
  async function only(...names) {
    for (const name of clients.keys()) {
      const channelId = discord.users.get(name).guilds.has(HUB) ? CHAT : FRIENDS_CHAT;
      assert.equal((await say(name, 'disconnect', channelId)).ok, true, name);
    }
    await link(...names);
  }

  test('start and stop need an owner; an ignored command of an own account says why', async () => {
    await only('boss', 'actor');
    const refused = await say('actor', 'start');
    assert.deepEqual([refused.reactions, refused.ignored], ['', true]);
    assert.match(refused.error, /DISCORD_COMMAND_OWNERS/);
    assert.match((await say('boss', 'start')).error, /No Playing setup/);

    await post('/api/playing/save', { account: 'actor', guildId: HUB, channelId: CHAT, steps: [{ button: 'Join' }], intervalMs: 60_000 });
    assert.equal((await say('boss', 'start')).reactions, '✅');
    assert.equal(playingSessions.get('actor').active, true);
    assert.equal((await say('boss', 'stop')).reactions, '✅');
    assert.equal(playingSessions.get('actor').active, false);
  });

  test('with a command channel, commands elsewhere are ignored', async () => {
    await only('boss');
    process.env.DISCORD_COMMAND_CHANNEL_ID = CHAT_2;
    try {
      const { settings: shown } = await settings();
      assert.deepEqual([shown.prefix, shown.channelId, shown.channelName, shown.owners], ['!', CHAT_2, 'chat-2', 1]);
      const elsewhere = await say('boss', 'stop');
      assert.deepEqual([elsewhere.reactions, elsewhere.ignored], ['', true]);
      assert.match(elsewhere.error, /DISCORD_COMMAND_CHANNEL_ID/);
      assert.equal((await say('boss', 'stop', CHAT_2)).reactions, '✅');
    } finally { delete process.env.DISCORD_COMMAND_CHANNEL_ID; }
  });

  test('time gathers every account that can enter, holds it there and brings it back', async () => {
    discord.addUser('elsewhere', { guilds: [FRIENDS] });
    await only('boss', 'by-hand', 'turning', 'turning-elsewhere', 'elsewhere', 'switched-off');
    await link('refused');
    await clients.get('refused').client.emit('shardDisconnect', { code: 4004 }, 0);
    await until(() => !clients.has('refused'), 'the refused account to go offline');
    await join(['by-hand'], HUB, LOUNGE, { selfMute: true });
    await join(['elsewhere'], FRIENDS, MAJLIS);
    const here = await startRotation(['turning', 'switched-off'], HUB, [LOUNGE, GAMING]);
    const there = await startRotation(['turning-elsewhere'], FRIENDS, [MAJLIS, DIWAN]);
    await say('switched-off', 'off');
    const names = ['boss', 'by-hand', 'turning', 'turning-elsewhere', 'switched-off'];
    const before = names.map(atDiscord);

    const started = await say('boss', `!time 1h <#${MUSIC}>`);
    assert.equal(started.reactions, '✅⚠️');
    assert.deepEqual(started.skipped.map(({ name }) => name).sort(), ['elsewhere', 'refused']);
    assert.ok(started.skipped.every(({ error }) => error));
    assert.deepEqual(roomsOf(...names), names.map(() => MUSIC));
    assert.equal(atDiscord('by-hand').mute, true);
    assert.equal(roomOf('elsewhere'), MAJLIS);
    const { timedRoom } = await settings();
    assert.deepEqual([timedRoom.channelId, [...timedRoom.accounts].sort()], [MUSIC, [...names].sort()]);
    assert.ok(timedRoom.endsAt - Date.now() > HOUR - 60_000);

    await nextStep(here);
    await nextStep(there);
    assert.deepEqual(roomsOf(...names), names.map(() => MUSIC), 'automation does not take them out');
    assert.match((await say('by-hand', 'off')).error, /time/);
    assert.equal((await say('boss', `time 5m ${LOUNGE}`)).ok, false, 'only one at a time');
    assert.equal((await post('/api/voice/leave', { accounts: ['by-hand'] })).status, 409);

    assert.equal((await say('boss', 'time off')).reactions, '✅');
    assert.deepEqual(names.map(atDiscord), before);
    assert.equal((await settings()).timedRoom, null);
    assert.deepEqual([here.pausedAccounts, there.pausedAccounts], [['switched-off'], []], 'who was off before stays off');
  });

  test('off, on and time keep a camera that is still connecting', async () => {
    await only('boss', 'filmed');
    const camera = () => server.mediaStreamers.get('filmed');
    const nextCamera = async (before) => until(() => camera() && camera() !== before && camera(), 'another start of the camera', 20_000);
    await startRotation(['filmed'], HUB, [LOUNGE, GAMING]);
    await post('/api/voice/state', { accounts: ['filmed'], selfVideo: true });
    let last = await nextCamera();

    assert.equal((await say('filmed', 'off')).ok, true);
    assert.equal(atDiscord('filmed'), null);
    const { voiceState } = server.loadAutomationTasks().roomsBeforeOff.find(({ userId }) => userId === discord.users.get('filmed').id);
    assert.equal(voiceState.selfVideo, true);
    assert.equal((await say('filmed', 'on')).ok, true);
    last = await nextCamera(last);

    assert.equal((await say('boss', `time 1h ${MUSIC}`)).ok, true);
    last = await nextCamera(last);
    await until(() => roomOf('filmed') === MUSIC, 'the room of time');
    assert.equal((await say('boss', 'time off')).ok, true);
    await nextCamera(last);
    await until(() => [LOUNGE, GAMING].includes(roomOf('filmed')), 'its earlier room');
    await post('/api/voice/state', { accounts: ['filmed'], selfVideo: false });
  });

  test('time ends for everyone when one account is taken out of the room', async () => {
    await only('boss', 'taken', 'staying');
    await join(['taken', 'staying'], HUB, LOUNGE);
    await say('boss', `time 1h ${MUSIC}`);
    const { id } = discord.users.get('taken');
    discord.setVoice(id, { ...discord.voice.get(id), channel_id: GAMING });
    await until(async () => (await settings()).timedRoom === null, 'the end of the timed room', 10_000);
    assert.deepEqual(roomsOf('boss', 'taken', 'staying'), [null, GAMING, LOUNGE]);
  });

  test('an account that is cut off during time goes to its earlier room when it is linked again', async () => {
    await only('boss', 'cut-off');
    await join(['cut-off'], HUB, LOUNGE, { selfDeaf: true });
    await say('boss', `time 1h ${MUSIC}`);
    clients.get('cut-off').client.emit('shardDisconnect', { code: 4004 }, 0);
    await until(() => !clients.has('cut-off'), 'the account to go offline');
    const ended = await say('boss', 'time off');
    assert.deepEqual([ended.reactions, ended.skipped], ['✅⚠️', [{ name: 'cut-off', error: 'Account is not connected' }]]);
    await link('cut-off');
    await until(() => atDiscord('cut-off'), 'the account to return');
    assert.deepEqual(atDiscord('cut-off'), { room: LOUNGE, mute: false, deaf: true });
  });

  test('time knows after a restart where the accounts came from', async () => {
    await only('boss', 'traveller');
    await join(['traveller'], HUB, LOUNGE);
    await say('boss', `time 1h ${MUSIC}`);
    const saved = server.loadAutomationTasks().timedRoomOverride;
    await say('boss', 'time off');
    assert.equal(roomOf('traveller'), LOUNGE);

    // What the start-up does with the saved file, while the accounts are still in the room.
    await server.restoreTimedRoomOverride(saved);
    assert.deepEqual(roomsOf('boss', 'traveller'), [MUSIC, MUSIC]);
    await say('boss', 'time off');
    assert.deepEqual(roomsOf('boss', 'traveller'), [null, LOUNGE]);
  });

  test('time is refused when the room is too small or nobody may enter', async () => {
    await only('boss', 'one', 'two');
    await join(['one'], HUB, LOUNGE);
    assert.match((await say('boss', `time 5m ${DUO}`)).error, /السعة 1/);
    assert.match((await say('boss', `time 5m ${CHAT}`)).error, /No connected account can enter/);
    assert.match((await say('boss', 'time soon')).error, /time 10m/);
    assert.equal((await say('boss', 'time off')).ok, false);
    assert.deepEqual(roomsOf('boss', 'one', 'two'), [null, LOUNGE, null]);
    assert.equal((await settings()).timedRoom, null);
  });
});

describe('commands of an account whose requests Discord refuses', () => {
  /** Every request about the reactions of this message, in order. */
  const reactionsBy = (messageId) => discord.requests.filter(({ endpoint }) => endpoint.includes(`/messages/${messageId}/reactions/`))
    .map(({ user, method, endpoint }) => `${user} ${method} ${decodeURIComponent(endpoint.split('/').at(-2))}`);
  function drop(...names) {
    for (const name of names) { clients.get(name).client.destroy(); clients.delete(name); }
  }
  before(() => drop(...clients.keys()));

  test('one other account in the channel shows the result with one request, and the refused token is not used again', async () => {
    discord.addUser('only-friends', { guilds: [FRIENDS] });
    await link('only-friends', 'barred', 'helper', 'idle');
    discord.answers.push(({ user }) => (user === 'barred' ? app.FakeDiscord.json(401, { message: '401: Unauthorized', code: 0 }) : undefined));

    const first = await say('barred', `rot ${LOUNGE} ${GAMING}`);
    assert.deepEqual([first.ok, first.reactions], [true, '✅'], 'the command works and its result is seen');
    assert.ok([LOUNGE, GAMING].includes(roomOf('barred')));
    assert.deepEqual(reactionsBy(first.messageId).filter((step) => !step.startsWith('barred')), ['helper PUT ✅']);

    await until(() => clients.get('barred').requestsRefusedUntil, 'the refusal to be confirmed');
    const second = await say('barred', 'rot');
    assert.deepEqual([second.ok, second.reactions], [false, '❌']);
    assert.deepEqual(reactionsBy(second.messageId), ['helper PUT ❌'], 'one request, and none with the refused token');
    const inOtherServer = await say('barred', 'rot', FRIENDS_CHAT);
    assert.deepEqual(reactionsBy(inOtherServer.messageId), ['only-friends PUT ❌'], 'only an account that is in the channel');
    assert.equal(clients.has('barred'), true, 'the account stays');
  });

  test('no reaction is repeated in vain, and without another account the command still works', async () => {
    const helpers = ['helper', 'idle', 'third'];
    await link('third');
    drop('only-friends');
    const answer = (status, body) => app.FakeDiscord.json(status, body);
    let reply = () => answer(403, { message: 'Missing Permissions', code: 50013 });
    discord.answers.push(({ user, endpoint }) => (reply && helpers.includes(user) && endpoint.includes('/reactions/') ? reply(user) : undefined));
    const inChat = async (channelId) => reactionsBy((await say('barred', 'rot', channelId)).messageId);
    assert.deepEqual(await inChat(CHAT), ['helper PUT ❌', 'idle PUT ❌'], 'two at most');
    assert.deepEqual(await inChat(CHAT), ['third PUT ❌'], 'who may not react here is not asked again');
    assert.deepEqual(await inChat(CHAT), [], 'then nobody is');

    // Not the fault of the account that helps: another one would only add a request.
    reply = () => answer(404, { message: 'Unknown Message', code: 10008 });
    assert.deepEqual(await inChat(CHAT_2), ['helper PUT ❌']);

    // The app learns from the answers of Discord which token is not taken, one account at a time.
    reply = (user) => (user === 'helper' ? answer(401, { message: '401: Unauthorized', code: 0 }) : undefined);
    discord.answers.push(({ user }) => (reply && user === 'helper' ? answer(401, { message: '401: Unauthorized', code: 0 }) : undefined));
    assert.deepEqual(await inChat(CHAT_2), ['helper PUT ❌', 'idle PUT ❌']);
    await until(() => clients.get('helper').requestsRefusedUntil, 'the refusal of the helper to be confirmed');
    assert.deepEqual(await inChat(CHAT_2), ['idle PUT ❌'], 'a refused helper is not chosen again');
    assert.equal(clients.has('helper'), true, 'and it stays connected');
    reply = null;

    // Many commands in a short time: the reactions of others end before they are too many.
    for (let command = 0; command < 12; command += 1) await say('barred', 'rot', CHAT_2);
    const byOthers = discord.requests.filter(({ user, endpoint }) => [...helpers, 'only-friends'].includes(user) && endpoint.includes('/reactions/'));
    assert.equal(byOthers.length, 10, 'ten in a minute, of all accounts and commands together');

    drop(...helpers);
    const alone = await say('barred', 'off');
    assert.deepEqual([alone.ok, alone.reactions, reactionsBy(alone.messageId)], [true, '', []]);
    assert.equal(roomOf('barred'), null);
    assert.equal((await settings()).recent[0].ok, true, 'the page shows the result');
  });
});
