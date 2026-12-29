'use strict';
// What the dashboard can do with running tasks, `time`, several rooms at once, the
// backup and the Video and Stream log, against the simulated Discord.
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const app = require('./helpers/app');
const { discord, server, get, post, connect, atDiscord, join, nextStep, until } = app;
const { HUB, LOUNGE, GAMING, MUSIC, DUO, STAFF, CHAT } = app.places;
const { clients, playingSessions, rotations, stateCycles } = server;

const HOUR = 3_600_000;
const roomOf = (name) => atDiscord(name)?.room ?? null;
const roomsOf = (...names) => names.map(roomOf);
const change = (what, task, body) => post(`/api/voice/task/${what}`, { type: rotations.has(task.id) ? 'rotation' : 'cycle', id: task.id, ...body });

async function startRotation(accounts, channelIds) {
  const { id, error } = await post('/api/voice/rotation/start', { accounts, guildId: HUB, channelIds, intervalMs: HOUR });
  assert.ok(id, error);
  const task = rotations.get(id);
  await until(() => !task.running && accounts.every((name) => channelIds.includes(roomOf(name))), 'the first room of the rotation');
  return task;
}
/** Starts the server on a data folder of its own and returns what the script answers. */
async function startElsewhere(t, files, script) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-elsewhere-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dataDir, name), text);
  await promisify(execFile)(process.execPath, ['-e', `
    const server = require('./server');
    (async () => {
      const web = await new Promise((resolve) => { const started = server.app.listen(0, '127.0.0.1', () => resolve(started)); });
      const get = async (address) => (await fetch('http://127.0.0.1:' + web.address().port + address)).json();
      const answer = await (${script})(server, get);
      require('fs').writeFileSync(process.env.DATA_DIR + '/answer.json', JSON.stringify(answer));
      process.exit(0);
    })();`], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dataDir }, timeout: 20_000 });
  return { dataDir, answer: JSON.parse(fs.readFileSync(path.join(dataDir, 'answer.json'), 'utf8')) };
}

before(app.start);
after(app.stop);

describe('running tasks, rooms and Playing', { concurrency: 32 }, () => {
  test('a running rotation takes another interval, other rooms and another order', async () => {
    connect('turner-a', 'turner-b');
    const task = await startRotation(['turner-a', 'turner-b'], [LOUNGE, GAMING]);
    const planned = { ...task.accountNextAt };
    const saved = await change('update', task, { intervalMs: 2 * HOUR, channelIds: [GAMING, MUSIC], randomOrder: true });
    assert.equal(saved.success, true, saved.error);
    for (const name of task.accounts) assert.ok(Math.abs(task.accountNextAt[name] - planned[name] - HOUR) < 1000, 'the new interval counts from the last step');
    assert.deepEqual([task.intervalMs, task.channels, task.randomOrder], [2 * HOUR, [GAMING, MUSIC], true]);
    assert.deepEqual(server.loadAutomationTasks().rotations.find(({ id }) => id === task.id).channels, [GAMING, MUSIC], 'a restart keeps the change');
    await nextStep(task);
    for (const room of roomsOf('turner-a', 'turner-b')) assert.ok([GAMING, MUSIC].includes(room));

    const refused = await change('update', task, { channelIds: [GAMING, CHAT], intervalMs: HOUR });
    assert.equal(refused.status, 400);
    assert.match(refused.error, /^The task was not changed because some accounts cannot enter the new rooms: turner-a/);
    assert.deepEqual([task.intervalMs, task.channels], [2 * HOUR, [GAMING, MUSIC]], 'a refused change changes nothing');
    assert.equal((await change('update', task, { channelIds: [GAMING] })).status, 400);
    assert.equal((await change('update', { id: 'gone' }, { intervalMs: HOUR })).status, 404);
  });

  test('a running state cycle takes other states, and an account keeps its place among them', async () => {
    connect('cycler');
    await join(['cycler'], HUB, LOUNGE);
    const { id } = await post('/api/voice/state-cycle/start', { accounts: ['cycler'], guildId: HUB, states: [{ selfMute: true }, { selfDeaf: true }], intervalMs: HOUR });
    const task = stateCycles.get(id);
    await until(() => !task.running && (atDiscord('cycler').mute || atDiscord('cycler').deaf), 'the first state');
    const wasMuted = atDiscord('cycler').mute;
    const saved = await change('update', task, { states: [{}, { selfDeaf: true }, { selfMute: true }] });
    assert.equal(saved.success, true, saved.error);
    assert.equal(server.stateCycleStateForAccount(task, 'cycler').selfMute === true, wasMuted);
    await nextStep(task);
    assert.notDeepEqual([atDiscord('cycler').mute, atDiscord('cycler').deaf], [wasMuted, !wasMuted], 'the next step is another state');
    assert.equal((await change('update', task, { states: [{ selfMute: true }] })).status, 400);
    assert.equal(roomOf('cycler'), LOUNGE);
  });

  test('one account or the whole task can pause and go on, and nobody leaves the room', async () => {
    connect('pauser-a', 'pauser-b');
    const task = await startRotation(['pauser-a', 'pauser-b'], [LOUNGE, GAMING]);
    const [roomA, roomB] = roomsOf('pauser-a', 'pauser-b');
    assert.deepEqual((await change('pause', task, { accounts: ['pauser-a'], paused: true })).results.map(({ name, ok }) => [name, ok]), [['pauser-a', true]]);
    await nextStep(task);
    const [stayed, moved] = roomsOf('pauser-a', 'pauser-b');
    assert.equal(stayed, roomA);
    assert.notEqual(moved, roomB);

    assert.deepEqual((await change('pause', task, { paused: true })).results.map(({ name }) => name), ['pauser-b'], 'the other one is paused already');
    await nextStep(task);
    assert.deepEqual(roomsOf('pauser-a', 'pauser-b'), [stayed, moved]);
    assert.deepEqual((await change('pause', task, { paused: false })).results.map(({ name, ok }) => [name, ok]), [['pauser-a', true], ['pauser-b', true]]);
    await nextStep(task);
    const [after, afterB] = roomsOf('pauser-a', 'pauser-b');
    assert.notEqual(after, stayed);
    assert.notEqual(afterB, moved);
    assert.equal((await change('pause', task, { paused: 'yes' })).status, 400);
  });

  test('an account that is taken out stays in its room, and the last one ends the task', async () => {
    connect('taken-out', 'last-one');
    const task = await startRotation(['taken-out', 'last-one'], [LOUNGE, GAMING]);
    const room = roomOf('taken-out');
    const first = await change('remove-accounts', task, { accounts: ['taken-out'] });
    assert.deepEqual([first.removed, first.stopped, task.accounts], [['taken-out'], false, ['last-one']]);
    await nextStep(task);
    assert.equal(roomOf('taken-out'), room);
    const last = await change('remove-accounts', task, { accounts: ['last-one'] });
    assert.deepEqual([last.removed, last.stopped, rotations.has(task.id)], [['last-one'], true, false]);
    assert.ok(roomOf('last-one'));
    assert.equal((await post('/api/voice/task/pause', { type: 'rotation', id: task.id, paused: true })).status, 404);
  });

  test('accounts are spread evenly over the rooms that each of them can enter', async () => {
    const names = ['spread-1', 'spread-2', 'spread-3', 'spread-4', 'spread-5', 'guest'];
    connect(...names);
    clients.set('spread-off', { client: { user: null }, token: 'x', connectedAt: 0 });
    // One place in DUO, and "guest" may not enter STAFF.
    const { results } = await post('/api/voice/distribute-random', { accounts: names, guildId: HUB, channelIds: [DUO, STAFF, MUSIC] });
    assert.deepEqual(results.filter(({ ok }) => !ok), []);
    assert.deepEqual(names.map(roomOf), names.map((name) => results.find((result) => result.name === name).channelId));
    const inside = (room) => names.filter((name) => roomOf(name) === room).length;
    assert.equal(inside(DUO), 1);
    assert.notEqual(roomOf('guest'), STAFF);
    assert.ok(Math.abs(inside(STAFF) - inside(MUSIC)) <= 1, 'as evenly as the rooms allow');

    const full = await post('/api/voice/distribute-random', { accounts: names.slice(0, 3), guildId: HUB, channelIds: [DUO] });
    assert.deepEqual(full.results.filter(({ ok }) => !ok).map(({ error }) => error), Array(names.slice(0, 3).filter((name) => roomOf(name) !== DUO).length).fill('Voice channel is full'));
    clients.delete('spread-off');
  });

  test('Playing presses every wanted button of a message once per round', async () => {
    connect('two-buttons');
    const clicks = [];
    const message = {
      id: '1', channelId: CHAT, createdTimestamp: Date.now(), client: {}, clickButton: async (button) => { clicks.push(button); },
      components: [{ components: ['Join', 'Leave', 'Ready'].map((label) => ({ type: 2, customId: label.toLowerCase(), label })) }],
    };
    clients.get('two-buttons').client.channels.cache.get(CHAT).messages.fetch = async () => new Map([[message.id, message]]);
    await post('/api/playing/save', { account: 'two-buttons', guildId: HUB, channelId: CHAT, steps: [{ button: 'Join' }, { button: 'Ready' }] });
    const session = playingSessions.get('two-buttons');
    assert.equal(session.intervalMs, 60_000, 'the check is made every minute unless something else is chosen');
    const rest = () => session.nextAt - Date.now();
    await post('/api/playing/start', { accounts: ['two-buttons'] });
    await until(() => clicks.length === 1 && !session.running, 'the first button');
    assert.ok(rest() < 6000, 'the second button does not wait for the next check');
    await until(() => clicks.length === 2 && !session.running, 'the second button', 8000);
    assert.ok(rest() > 50_000, 'the round is over');
    server.schedulePlaying(session, 0);
    await until(() => clicks.length === 3 && !session.running, 'the next round', 8000);
    assert.ok(rest() < 6000, 'the next round has both buttons again');
    assert.deepEqual(clicks, ['join', 'ready', 'join']);
    await post('/api/playing/stop', { account: 'two-buttons' });
  });
});

test('time can be started, extended and ended on the page', async () => {
  const timed = async () => (await get('/api/discord/commands')).timedRoom;
  const names = [...clients.keys()];
  const before = names.map(atDiscord);
  assert.equal((await post('/api/voice/time/extend', { durationMs: HOUR })).status, 409);
  assert.equal((await post('/api/voice/time/start', { guildId: HUB, channelId: MUSIC, durationMs: 25 * HOUR })).status, 400);

  const started = await post('/api/voice/time/start', { guildId: HUB, channelId: MUSIC, durationMs: HOUR });
  assert.equal(started.success, true, started.error);
  assert.deepEqual(started.results.map(({ name, ok }) => [name, ok]).sort(), names.map((name) => [name, true]).sort());
  assert.deepEqual(names.map(roomOf), names.map(() => MUSIC));
  assert.equal((await post('/api/voice/time/start', { guildId: HUB, channelId: LOUNGE, durationMs: HOUR })).status, 409, 'only one at a time');

  const task = [...rotations.values()][0];
  assert.equal((await change('pause', task, { paused: false })).status, 409, 'its accounts belong to `time`');
  assert.equal((await change('remove-accounts', task, { accounts: task.accounts })).status, 409);
  assert.equal((await post('/api/voice/distribute-random', { guildId: HUB, channelIds: [LOUNGE, GAMING] })).status, 409);

  const { endsAt } = await post('/api/voice/time/extend', { durationMs: 2 * HOUR });
  assert.equal(endsAt, started.endsAt + 2 * HOUR);
  assert.deepEqual([(await timed()).endsAt, (await timed()).finishing], [endsAt, false]);
  assert.equal(server.loadAutomationTasks().timedRoomOverride.endsAt, endsAt, 'a restart keeps the new end');
  assert.equal((await post('/api/voice/time/extend', { durationMs: 22 * HOUR })).status, 409, 'never more than 24 hours');

  const ended = await post('/api/voice/time/stop');
  assert.deepEqual(ended.results.filter(({ ok }) => !ok), []);
  assert.equal(await timed(), null);
  assert.deepEqual(names.map(atDiscord), before);
  assert.equal((await post('/api/voice/time/stop')).status, 409);
});

async function openBackup(password) {
  const response = await fetch(app.url('/api/storage/portable-backup/open'), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1' }, body: JSON.stringify({ password }),
  });
  return { status: response.status, cookie: (response.headers.get('set-cookie') || '').split(';')[0], ...await response.json() };
}
const downloadBackup = (cookie = '') => fetch(app.url('/api/storage/portable-backup'), { headers: { cookie } });

test('the backup is only given to someone who enters its password', async (t) => {
  const { now } = Date;
  t.after(() => { delete process.env.BACKUP_PASSWORD; Date.now = now; });
  connect('kept-safe');
  server.persistConnectedAccounts();
  const refused = async (answer, status, error) => {
    assert.deepEqual([answer.status, answer.accounts, answer.cookie || ''], [status, undefined, '']);
    assert.match(answer.error, error);
  };
  await refused(await openBackup('anything'), 503, /BACKUP_PASSWORD is not set/);
  await refused(await openBackup(''), 503, /BACKUP_PASSWORD is not set/);
  process.env.BACKUP_PASSWORD = 'Test-Backup-1';
  for (const wrong of ['', undefined, 'test-backup-1', 'Test-Backup-1 ', 'Test-Backup-12', { length: 13 }]) await refused(await openBackup(wrong), 403, /Wrong backup password/);
  for (const cookie of ['', 'voice_studio_backup=', 'voice_studio_backup=guessed']) {
    const answer = await downloadBackup(cookie);
    assert.deepEqual([answer.status, answer.headers.get('content-disposition')], [403, null]);
  }

  const opened = await openBackup('Test-Backup-1');
  assert.deepEqual([opened.status, opened.accounts > 0], [200, true]);
  assert.doesNotMatch(JSON.stringify(opened), /Test-Backup-1/);
  // A browser may ask for the same file twice.
  for (let time = 0; time < 2; time += 1) assert.equal(JSON.parse(await (await downloadBackup(opened.cookie)).text()).format, 'voice-studio-portable-backup');
  Date.now = () => now() + 11 * 60_000;
  assert.equal((await downloadBackup(opened.cookie)).status, 403, 'after ten minutes the password is needed again');

  // Right ones do not use up the attempts, wrong ones do; a quarter of an hour later it goes on.
  for (let time = 0; time < 12; time += 1) assert.equal((await openBackup('Test-Backup-1')).status, 200);
  Date.now = () => now() + 30 * 60_000;
  for (let time = 0; time < 10; time += 1) assert.equal((await openBackup('wrong')).status, 403);
  await refused(await openBackup('Test-Backup-1'), 429, /Too many/);
  Date.now = () => now() + 46 * 60_000;
  assert.equal((await openBackup('Test-Backup-1')).status, 200);
});

test('the backup holds what is offline as well, and another server opens it', async (t) => {
  process.env.BACKUP_PASSWORD = 'Test-Backup-2';
  t.after(() => { delete process.env.BACKUP_PASSWORD; });
  connect('at-home', 'saved-only');
  const task = await startRotation(['at-home', 'saved-only'], [LOUNGE, GAMING]);
  await post('/api/playing/save', { account: 'saved-only', guildId: HUB, channelId: CHAT, steps: [{ button: 'Join' }], intervalMs: 5000 });
  server.persistConnectedAccounts();
  const everyone = [...clients.keys()].sort();
  clients.get('saved-only').client.destroy();
  clients.delete('saved-only');

  const summary = await openBackup('Test-Backup-2');
  assert.deepEqual([summary.accounts, summary.offline, summary.accountsUnreadable], [everyone.length, 1, false]);
  assert.deepEqual([summary.tasks, summary.playing], [rotations.size + stateCycles.size, playingSessions.size]);

  const response = await downloadBackup(summary.cookie);
  const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition'))[1];
  const text = await response.text();
  assert.doesNotMatch(text, new RegExp(discord.users.get('saved-only').token.slice(0, 20)), 'no token is readable');
  // Earlier versions wrote profile images after the first line, one per line.
  const older = `${text.slice(0, -1)},"profile":{"index":{"avatars":[{"id":"1","filename":"1.png"}],"banners":[]}},"images":[\n{"kind":"avatars","file":"1.png","data":"AAAA"}\n]}\n`;
  const open = `async (server) => ({
    accounts: server.loadAccounts().map(({ name }) => name).sort(),
    tasks: server.loadAutomationTasks().rotations.map(({ id, accounts }) => [id, accounts]),
    playing: [...server.playingSessions.values()].map(({ account, intervalMs }) => [account, intervalMs]),
  })`;
  const opened = await Promise.all([
    startElsewhere(t, { [name]: text }, open),
    startElsewhere(t, { [name]: older }, open),
    // An editor may have changed the lines of the file.
    startElsewhere(t, { [name]: JSON.stringify(JSON.parse(older), null, 2), 'accounts.json': '[]' }, open),
  ]);
  for (const { answer } of opened) {
    assert.deepEqual(answer.accounts, everyone);
    assert.deepEqual(answer.tasks.find(([id]) => id === task.id), [task.id, ['at-home', 'saved-only']]);
    assert.deepEqual(answer.playing.find(([account]) => account === 'saved-only'), ['saved-only', 5000], 'an interval that was chosen stays');
  }
});

test('a server that is asked to stop saves everything first', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-stopping-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // Without the internet, so that nothing is asked from Discord.
  const offline = 'data:text/javascript,globalThis.fetch=async()=>{throw new Error("offline")}';
  const child = spawn(process.execPath, ['--import', offline, 'server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dataDir, PORT: '0' } });
  t.after(() => child.kill('SIGKILL'));
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => { said += text; });
  await until(() => said.includes('Voice Studio listening'), 'the server to start', 20_000);
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => { child.on('exit', resolve); });
  assert.equal(code, 0, said);
  assert.doesNotMatch(said, /persistence failed/);
  for (const name of ['voice-sessions.json', 'automation-tasks.json', 'playing-sessions.json']) assert.ok(fs.existsSync(path.join(dataDir, name)), name);
});

test('the media log tells what became of every camera and stream, also before the restart', async (t) => {
  const line = (second, event, details) => JSON.stringify({
    time: new Date(Date.UTC(2026, 0, 1, 12, 0, second)).toISOString(), level: 'info', event, account: 'cam', guildId: HUB, channelId: LOUNGE, mediaKind: 'camera', ...details,
  });
  const timeout = 'Dedicated media voice connection timed out after 20 seconds';
  const log = [
    line(0, 'media.join.start'),
    line(5, 'media.queue_complete', { ok: false, error: timeout }),
    line(6, 'media.restart_scheduled', { delayMs: 30_000 }),
    line(20, 'media.queue_complete', { ok: false, cancelled: true, error: 'cancelled' }),
    line(40, 'media.queue_complete', { ok: false, error: timeout }),
    line(41, 'media.automatic_recovery_paused'),
    line(50, 'media.ready', { durationMs: 2400 }),
    line(55, 'stream.runtime_failed', { mediaKind: 'go-live', live: true, error: 'socket closed, token=abc.def' }),
    '{"event":"cut off',
  ];
  const oldSetup = { account: 'player', channelId: CHAT, steps: [{ button: 'Join' }], intervalMs: 5000 };
  const { answer } = await startElsewhere(t, {
    'media-events.log': `${log.join('\n')}\n`,
    'playing-sessions.json': JSON.stringify([oldSetup, { ...oldSetup, account: 'fast-player', version: 2 }]),
  }, `async (server, get) => ({
    outcomes: (await get('/api/voice/media-outcomes')).outcomes,
    playing: [...server.playingSessions.values()].map(({ account, intervalMs }) => [account, intervalMs]),
  })`);
  assert.deepEqual(answer.outcomes.map(({ outcome, mediaKind, times, error, durationMs, nextTryMs, paused }) => [outcome, mediaKind, times, error, durationMs, nextTryMs, paused].map((value) => value ?? null)), [
    ['interrupted', 'go-live', 1, 'socket closed, token=[redacted]', null, null, null],
    ['started', 'camera', 1, null, 2400, null, null],
    ['failed', 'camera', 2, timeout, null, null, true],
  ]);
  assert.deepEqual(answer.playing, [['player', 60_000], ['fast-player', 5000]], 'only a setup with the old default is moved to one check per minute');
});
