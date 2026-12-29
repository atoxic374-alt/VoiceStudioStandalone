'use strict';
// Nickname, bio and status, their rotation, and the removal of accounts, against the
// simulated Discord. What counts is what Discord has in the end, not what the server says.
process.env.Limit = '100'; // accounts, read when the server starts
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./helpers/app');
const { HumanBehaviorSimulator } = require('../humanBehaviorModule');
const { FakeDiscord, discord, server, get, post, connect, atDiscord, join, until, eventsOf } = app;
const { HUB, FRIENDS, LOUNGE, GAMING, CHAT } = app.places;
const { clients, rotations, playingSessions } = server;

const HOUR = 3_600_000;
const { json } = FakeDiscord;
const user = (name) => discord.users.get(name);
/** The nickname is the one in the server HUB; bio and status are those of all Discord. */
const onDiscord = (name) => ({ nickname: user(name).members.get(HUB)?.nick || null, bio: user(name).bio, status: user(name).customStatus?.text || null });
/** The status that other people see beside the account. */
const seenByOthers = (name) => (discord.presences.get(user(name).id) || []).find(({ type }) => type === 4)?.state || null;
async function onPage(name) {
  const { texts, serverTexts } = (await get('/api/dashboard/snapshot')).clients.find((client) => client.name === name);
  return { ...texts, nickname: serverTexts[HUB]?.nickname || '' };
}
/** Starts a change of the texts, by default without the pause between two accounts. */
const change = (changes, more = {}) => post('/api/profile/texts/apply', { changes, cooldownSeconds: 0, ...more });
const runNow = async () => { const { run, results } = (await get('/api/profile/status')).texts; return { run, results }; };
const changed = () => until(async () => { const now = await runNow(); return !now.run.active && now; }, 'the end of the change');
/** Changes one kind of text and waits until the queue is through. */
async function apply(field, texts, guildId = field === 'nickname' ? HUB : '') {
  const answer = await change(Object.entries(texts).map(([account, text]) => ({ account, field, text, guildId })));
  return answer.run ? changed() : answer;
}
const requestsOf = (name) => discord.requests.filter((request) => request.user === name && request.method === 'PATCH');
const captcha = () => json(400, { captcha_key: ['captcha-required'], captcha_sitekey: 'x', captcha_service: 'hcaptcha' });
const savedFile = () => JSON.parse(fs.readFileSync(path.join(app.DATA_DIR, 'profile-texts.json'), 'utf8'));
function answerOnce(matches, response) {
  const answer = (request) => {
    if (!matches(request)) return undefined;
    discord.answers.splice(discord.answers.indexOf(answer), 1);
    return response();
  };
  discord.answers.push(answer);
}

HumanBehaviorSimulator.prototype.stepDelayMs = () => 0; // The tests skip only the waiting.
before(app.start);
after(app.stop);

test('a nickname, a bio and a status reach Discord, each alone, and others see the status', async () => {
  // `quiet`: Discord does not send the change back to the connection of this account.
  connect('writer', 'quiet-one');
  user('quiet-one').quiet = true;
  for (const name of ['writer', 'quiet-one']) {
    const steps = [
      ['nickname', 'Majesty', `/guilds/${HUB}/members/@me`, { nick: 'Majesty' }],
      ['bio', 'إن مع العسر يسرا', '/users/@me/profile', { bio: 'إن مع العسر يسرا' }],
      ['status', 'Only A 🌙', '/users/@me/settings', { custom_status: { text: 'Only A 🌙', emoji_id: null, emoji_name: null, expires_at: null } }],
    ];
    const expected = onDiscord(name);
    for (const [field, text, endpoint, body] of steps) {
      const { results } = await apply(field, { [name]: text });
      assert.deepEqual([results.length, results[0].ok, results[0].text], [1, true, text], results[0].error);
      expected[field] = text;
      assert.deepEqual(onDiscord(name), expected, 'the other two stay');
      const last = requestsOf(name).at(-1);
      assert.deepEqual([last.endpoint, last.body], [endpoint, body]);
      assert.equal((await onPage(name))[field], text, 'the page shows it at once');
    }
    assert.equal(seenByOthers(name), 'Only A 🌙');

    // An empty text removes what is there.
    for (const field of ['bio', 'status', 'nickname']) {
      const [result] = (await apply(field, { [name]: '' })).results;
      assert.deepEqual([result.ok, result.text, result.before], [true, '', expected[field]], result.error);
    }
    assert.deepEqual(onDiscord(name), { nickname: null, bio: '', status: null });
    assert.equal(user(name).globalName, name, 'the name that all of Discord shows was never touched');
    assert.equal(seenByOthers(name), null);
    assert.deepEqual(await onPage(name), { nickname: '', bio: '', status: '' });
  }
  assert.equal((await apply('nickname', { writer: 'Majesty' }, '')).status, 400, 'a nickname needs a server');
});

// The login library fails at a status with more than 128 letters, wherever it comes from,
// and an emoji counts as two there. Such a status must never reach Discord.
test('the longest texts are set, and a longer one is refused before Discord is asked', async () => {
  connect('long-writer');
  for (const [field, limit] of [['nickname', 32], ['bio', 190], ['status', 128]]) {
    for (const text of ['م'.repeat(limit), '🌙'.repeat(limit / 2)]) {
      const [longest] = (await apply(field, { 'long-writer': text })).results;
      assert.equal(longest.ok, true, longest.error);
      assert.equal(onDiscord('long-writer')[field], text);
    }
    const asked = requestsOf('long-writer').length;
    for (const text of ['a'.repeat(limit + 1), '🌙'.repeat(limit / 2 + 1)]) {
      const [refused] = (await apply(field, { 'long-writer': text })).results;
      assert.equal(refused.ok, false);
      assert.match(refused.error, new RegExp(String(limit)));
      assert.deepEqual((await post('/api/profile/texts/list', { field, add: [text] })).tooLong, [text]);
    }
    assert.equal(requestsOf('long-writer').length, asked);
  }
});

test('one account that Discord refuses does not stop the others, and the reason is shown', async () => {
  connect('fine-a', 'refused-b', 'limited-c', 'captcha-d', 'ignored-e', 'fine-f');
  answerOnce(({ user: name }) => name === 'refused-b', () => json(400, { message: 'Invalid Form Body', code: 50035, errors: { nick: { _errors: [{ code: 'X', message: 'This name is not allowed' }] } } }));
  answerOnce(({ user: name }) => name === 'limited-c', () => json(429, { message: 'You are being rate limited.', retry_after: 0.1, global: false }, { 'retry-after': '0.1' }));
  answerOnce(({ user: name }) => name === 'captcha-d', captcha);
  answerOnce(({ user: name }) => name === 'ignored-e', () => json(200, { nick: null }));
  const names = ['fine-a', 'refused-b', 'limited-c', 'captcha-d', 'ignored-e', 'fine-f', 'not-connected'];
  const { run, results } = await apply('nickname', Object.fromEntries(names.map((name) => [name, `New ${name}`])));
  assert.deepEqual(results.map(({ account, ok }) => [account, ok]), [['fine-a', true], ['refused-b', false], ['limited-c', true], ['captcha-d', false], ['ignored-e', false], ['fine-f', true], ['not-connected', false]]);
  assert.deepEqual([run.done, run.total, run.fields], [7, 7, ['nickname']]);
  assert.equal(results[1].error, 'This name is not allowed');
  assert.equal(results[3].needsOwner, true);
  for (const name of ['fine-a', 'limited-c', 'fine-f']) assert.equal(onDiscord(name).nickname, `New ${name}`);
  assert.equal(onDiscord('refused-b').nickname, null);
  // The page follows every account, and the token in Discord's answer never leaves the server.
  assert.ok(names.every((name) => eventsOf('profile.text.progress').some((event) => event.account === name && ['done', 'failed'].includes(event.status))));
  assert.doesNotMatch(JSON.stringify([results, eventsOf('profile.text.progress')]), /fake\.token/);
});

test('a bio that the owner finishes in the Discord app is noticed, and nothing is sent again', async () => {
  const names = ['hand-a', 'hand-b'];
  const isBio = ({ endpoint }) => endpoint === '/users/@me/profile';
  for (const name of names) {
    discord.addUser(name, { guilds: [HUB] });
    assert.equal((await post('/api/discord/connect', { name, token: user(name).token })).success, true);
    answerOnce((request) => request.user === name && isBio(request), captcha);
  }
  const { results } = await apply('bio', { 'hand-a': 'Festina lente', 'hand-b': 'Festina lente' });
  assert.deepEqual(results.map(({ ok, needsOwner, wanted, before }) => [ok, needsOwner, wanted, before]), names.map(() => [false, true, 'Festina lente', '']));
  const check = async () => (await post('/api/profile/texts/check')).results.map(({ ok, needsOwner, text }) => [ok, needsOwner, text]);
  assert.deepEqual(await check(), names.map(() => [false, true, undefined]), 'nothing has changed yet');

  // Discord tells the first account of its new bio; for the second one the owner asks.
  discord.changeProfile(user('hand-a'), '/users/@me/profile', { bio: 'Festina lente' });
  await until(async () => (await runNow()).results[0].ok, 'the change of the first account');
  user('hand-b').bio = 'Carpe diem'; // another text than the planned one
  assert.deepEqual(await check(), [[true, false, 'Festina lente'], [true, false, 'Carpe diem']]);
  assert.equal((await onPage('hand-b')).bio, 'Carpe diem');
  for (const name of names) {
    assert.ok(eventsOf('profile.text.progress').some(({ account, status, byHand }) => account === name && status === 'done' && byHand), 'the page follows');
    assert.equal(requestsOf(name).filter(isBio).length, 1);
  }
});

test('all three change account by account, a bio with Nitro only in the server', async () => {
  discord.addUser('nitro', { guilds: [HUB, FRIENDS], premiumType: 2 });
  connect('nitro', 'plain');
  const client = async (name) => (await get('/api/dashboard/snapshot')).clients.find((item) => item.name === name);
  assert.deepEqual([(await client('nitro')).serverBio, (await client('plain')).serverBio], [true, false]);
  const from = discord.requests.length;
  // The page sends one kind after the other; the queue still goes account by account.
  await change([
    { account: 'nitro', field: 'nickname', text: 'Majesty', guildId: HUB }, { account: 'plain', field: 'nickname', text: 'Only A', guildId: HUB },
    { account: 'nitro', field: 'bio', text: 'Less is more', guildId: HUB }, { account: 'plain', field: 'bio', text: 'Carpe diem' },
    { account: 'nitro', field: 'status', text: 'one', guildId: HUB }, { account: 'plain', field: 'status', text: 'two' },
  ]);
  const { run, results } = await changed();
  assert.deepEqual(results.filter(({ ok }) => !ok), []);
  assert.deepEqual([run.fields, run.done, results.length], [['nickname', 'bio', 'status'], 2, 6]);
  assert.deepEqual(discord.requests.slice(from).filter(({ method }) => method === 'PATCH').map((request) => `${request.user} ${request.endpoint}`), [
    `nitro /guilds/${HUB}/members/@me`, `nitro /guilds/${HUB}/members/@me`, 'nitro /users/@me/settings',
    `plain /guilds/${HUB}/members/@me`, 'plain /users/@me/profile', 'plain /users/@me/settings',
  ]);
  assert.deepEqual([user('nitro').members.get(HUB), user('nitro').bio], [{ nick: 'Majesty', bio: 'Less is more' }, ''], 'the bio of all Discord stays');
  assert.deepEqual(onDiscord('plain'), { nickname: 'Only A', bio: 'Carpe diem', status: 'two' });
  assert.deepEqual((await client('nitro')).serverTexts, { [HUB]: { nickname: 'Majesty', bio: 'Less is more' } });
  // Discord does not tell what a server showed before; from now on it is known.
  const before = async (text) => (await apply('bio', { nitro: text }, HUB)).results[0].before;
  assert.equal(results.find(({ account, field }) => account === 'nitro' && field === 'bio').before, undefined);
  assert.equal(await before('Festina lente'), 'Less is more');

  const [refused] = (await apply('bio', { plain: 'Only here' }, HUB)).results;
  assert.equal(refused.ok, false, 'without Nitro there is no bio of a server');
  assert.equal(onDiscord('plain').bio, 'Carpe diem');
  assert.equal((await apply('nickname', { nitro: 'x' }, '123')).results[0].error, 'الحساب ليس عضوًا في هذا السيرفر');

  // A rotation changes the bio in the same place.
  const { rotations: all } = await post('/api/profile/rotation/start', {
    field: 'bio', texts: ['first', 'second'], intervalMs: HOUR, cooldownSeconds: 0,
    changes: [{ account: 'nitro', text: 'first', guildId: HUB }, { account: 'plain', text: 'second' }],
  });
  const { id, servers } = all.find(({ accounts }) => accounts.includes('nitro'));
  assert.deepEqual(servers, { nitro: HUB });
  await until(() => user('nitro').members.get(HUB).bio === 'first' && user('plain').bio === 'second', 'the first step');
  assert.equal(user('nitro').bio, '');
  await post('/api/profile/rotation/stop', { id });
});

test('the queue waits between two accounts, takes no second change, and can be stopped', async () => {
  const names = ['queue-a', 'queue-b', 'queue-c'];
  connect(...names);
  const changes = names.map((account) => ({ account, field: 'status', text: `hello ${account}` }));
  const at = {};
  const note = ({ user: name, method }) => { if (method === 'PATCH') at[name] ??= Date.now(); };
  discord.answers.push(note);
  const { run } = await change(changes, { cooldownSeconds: 1 });
  assert.deepEqual([run.active, run.total, run.cooldownMs], [true, 3, 1000]);
  assert.equal((await change(changes)).status, 409, 'one change at a time');
  const pause = await until(async () => { const now = await runNow(); return now.run.nextAt && now; }, 'the pause after the first account');
  assert.deepEqual([pause.run.done, pause.run.current, pause.results.length], [1, 'queue-b', 1]);
  assert.ok(pause.run.nextAt > Date.now() && pause.run.nextAt <= Date.now() + 1000);
  await changed();
  assert.deepEqual(names.map((name) => onDiscord(name).status), names.map((name) => `hello ${name}`));
  for (const [first, second] of [names.slice(0, 2), names.slice(1)]) assert.ok(at[second] - at[first] >= 990, `${at[second] - at[first]} ms between ${first} and ${second}`);
  discord.answers = discord.answers.filter((answer) => answer !== note);

  // Without a time from the page it is ten seconds, and a stop does not wait them out.
  const { run: usual } = await post('/api/profile/texts/apply', { changes: names.map((account) => ({ account, field: 'status', text: 'later' })) });
  assert.equal(usual.cooldownMs, 10_000);
  await until(async () => (await runNow()).run.nextAt, 'the long pause');
  const began = Date.now();
  await post('/api/profile/texts/stop');
  const end = await changed();
  assert.ok(Date.now() - began < 2000);
  assert.deepEqual([end.run.done, end.results.length, names.map((name) => onDiscord(name).status)], [1, 1, ['later', 'hello queue-b', 'hello queue-c']]);
  assert.deepEqual([eventsOf('profile.text.run').at(-1).run.active, (await post('/api/profile/texts/clear')).run], [false, null]);
  assert.deepEqual(await runNow(), { run: null, results: [] });
});

test('the own list keeps new lines, says what it knows already, and survives a restart', async () => {
  const added = await post('/api/profile/texts/list', { field: 'nickname', add: ['Majesty', ' Mohammed ', 'Majesty', 'x'.repeat(33)] });
  assert.deepEqual([added.list, added.added, added.tooLong], [['Majesty', 'Mohammed'], 2, ['x'.repeat(33)]]);
  assert.equal((await post('/api/profile/texts/list', { field: 'nickname', add: ['Majesty', 'Only A'] })).known, 1);
  assert.deepEqual((await post('/api/profile/texts/list', { field: 'nickname', remove: ['Mohammed'] })).list, ['Only A', 'Majesty']);
  assert.deepEqual(savedFile().nickname, ['Only A', 'Majesty']);
  assert.equal((await post('/api/profile/texts/list', { field: 'avatar', add: ['x'] })).status, 400);
});

/** Starts a rotation and waits until its first step is over. */
async function startRotation(field, accounts, texts, more = {}) {
  const { rotations: all, error } = await post('/api/profile/rotation/start', { field, changes: accounts.map((account, index) => ({ account, text: texts[index] })), texts, intervalMs: HOUR, cooldownSeconds: 0, ...more });
  assert.ok(all, error);
  const { id } = all.find((rotation) => rotation.field === field && rotation.accounts.includes(accounts[0]));
  await until(async () => (await rotationNow(id)).nextAt > Date.now() + HOUR / 2, 'the first step');
  return id;
}
const rotationNow = async (id) => (await get('/api/profile/status')).texts.rotations.find((rotation) => rotation.id === id);
async function step(id) {
  await post('/api/profile/rotation/next', { id });
  await until(async () => { const now = await rotationNow(id); return !now.running && now.nextAt > Date.now() + HOUR / 2; }, 'the next step');
}

test('a rotation sets every status and bio of its list on Discord, and the nickname stays', async () => {
  for (const [field, names] of [['status', ['turn-a', 'turn-b']], ['bio', ['turn-a', 'turn-b']]]) {
    connect(...names.filter((name) => !clients.has(name)));
    const texts = ['first', 'second', 'third', 'fourth'];
    const id = await startRotation(field, names, texts);
    assert.deepEqual(names.map((name) => onDiscord(name)[field]), ['first', 'second'], 'the texts of the rows come first');
    const had = Object.fromEntries(names.map((name) => [name, [onDiscord(name)[field]]]));
    for (let round = 0; round < 3; round += 1) {
      await step(id);
      const now = names.map((name) => onDiscord(name)[field]);
      // At the end of a round an account may have a single text left.
      if (round < 2) assert.notEqual(now[0], now[1], 'not the same one at the same time');
      names.forEach((name, index) => had[name].push(now[index]));
    }
    for (const name of names) assert.deepEqual([...had[name]].sort(), [...texts].sort(), 'each text once before one comes again');
    if (field === 'status') for (const name of names) assert.equal(seenByOthers(name), had[name].at(-1));
    assert.deepEqual((await rotationNow(id)).problems, {});
    assert.deepEqual(names.map((name) => [onDiscord(name).nickname, user(name).globalName]), names.map((name) => [null, name]));
  }
  assert.match((await post('/api/profile/rotation/start', { field: 'nickname', changes: [{ account: 'turn-a' }], texts: ['a', 'b'], intervalMs: HOUR })).error, /النيكنيم يبقى ثابتًا/);
});

test('a rotation goes in order, can pause, loses accounts, and is saved', async () => {
  connect('order-a', 'order-b');
  const id = await startRotation('status', ['order-a', 'order-b'], ['1', '2', '3'], { randomOrder: false });
  const seen = [onDiscord('order-a').status];
  for (let round = 0; round < 3; round += 1) { await step(id); seen.push(onDiscord('order-a').status); }
  assert.deepEqual(seen, ['1', '2', '3', '1']);

  const { rotations: paused } = await post('/api/profile/rotation/pause', { id, paused: true });
  assert.equal(paused.find((rotation) => rotation.id === id).paused, true);
  assert.equal((await post('/api/profile/rotation/pause', { id, paused: false })).rotations.find((rotation) => rotation.id === id).paused, false);
  assert.deepEqual(savedFile().turns.find((turn) => turn.id === id).texts, ['1', '2', '3'], 'a restart keeps it');

  await post('/api/profile/rotation/remove-accounts', { id, accounts: ['order-b'] });
  const kept = onDiscord('order-b').status;
  await step(id);
  assert.deepEqual([(await rotationNow(id)).accounts, onDiscord('order-b').status], [['order-a'], kept]);
  await post('/api/profile/rotation/stop', { id });
  assert.equal(await rotationNow(id), undefined);
  assert.equal(savedFile().turns.some((turn) => turn.id === id), false);

  const start = (change) => post('/api/profile/rotation/start', { field: 'status', changes: [{ account: 'order-a' }], texts: ['a', 'b'], intervalMs: HOUR, ...change });
  assert.equal((await start({ intervalMs: 60_000 })).status, 400, 'too often');
  assert.equal((await start({ texts: ['a', 'a'] })).status, 400, 'nothing to rotate');
  assert.equal((await start({ changes: [] })).status, 400);
});

test('an account that Discord refuses waits for the owner after three times, and the others go on', async (t) => {
  connect('held-a', 'free-b');
  const refuse = ({ user: name }) => (name === 'held-a' ? json(403, { message: 'Missing Permissions', code: 50013 }) : undefined);
  discord.answers.push(refuse);
  t.after(() => { discord.answers = discord.answers.filter((answer) => answer !== refuse); });
  const id = await startRotation('bio', ['held-a', 'free-b'], ['a', 'b', 'c', 'd', 'e']);
  const first = onDiscord('free-b').bio;
  assert.deepEqual([(await rotationNow(id)).problems['held-a'].failures, first], [1, 'b']);
  await step(id);
  await step(id);
  assert.equal((await rotationNow(id)).problems['held-a'].held, true);
  assert.notEqual(onDiscord('free-b').bio, first);
  discord.answers = discord.answers.filter((answer) => answer !== refuse);
  await step(id); // "now" tries it again
  assert.deepEqual((await rotationNow(id)).problems, {});
  assert.ok(onDiscord('held-a').bio);
});

// --- Removing accounts for good --------------------------------------------
async function open(password, address = '/api/accounts/removal/open') {
  const response = await fetch(app.url(address), { method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1' }, body: JSON.stringify({ password }) });
  return { status: response.status, cookie: (response.headers.get('set-cookie') || '').split(';')[0], ...await response.json() };
}
async function remove(accounts, cookie = '') {
  const response = await fetch(app.url('/api/accounts/removal'), { method: 'POST', headers: { 'content-type': 'application/json', 'x-voice-studio': '1', cookie }, body: JSON.stringify({ accounts }) });
  return { status: response.status, ...await response.json() };
}
const isSaved = (name) => server.loadAccounts().some((account) => account.name === name);

test('no account is removed without the password, and the one for the backup opens only the backup', async (t) => {
  const { now } = Date;
  t.after(() => { delete process.env.BACKUP_PASSWORD; Date.now = now; });
  connect('protected');
  server.persistConnectedAccounts();
  assert.equal((await open('anything')).status, 503, 'without a password on the server nobody can do it');
  process.env.BACKUP_PASSWORD = 'Test-Removal-1';
  for (const wrong of ['', 'test-removal-1', 'Test-Removal-12']) {
    const answer = await open(wrong);
    assert.deepEqual([answer.status, answer.cookie], [403, '']);
  }
  const backup = await open('Test-Removal-1', '/api/storage/portable-backup/open');
  assert.equal(backup.status, 200);
  const { cookie } = await open('Test-Removal-1');
  const value = backup.cookie.split('=')[1];
  for (const other of ['', 'voice_studio_removal=', 'voice_studio_removal=guessed', backup.cookie, `voice_studio_removal=${value}`]) assert.equal((await remove(['protected'], other)).status, 403);
  assert.equal((await fetch(app.url('/api/storage/portable-backup'), { headers: { cookie } })).status, 403, 'and the other way round');
  assert.equal((await remove([], cookie)).status, 400);
  Date.now = () => now() + 11 * 60_000;
  assert.equal((await remove(['protected'], cookie)).status, 403, 'after ten minutes it is asked for again');
  Date.now = now;
  assert.ok(clients.has('protected') && isSaved('protected'));
  for (const address of ['/api/discord/disconnect', '/api/discord/disconnect-all']) assert.equal((await post(address, { name: 'protected' })).status, 403);
});

test('a removed account leaves the page, the files and every task, the others stay, and its token connects it again', async (t) => {
  process.env.BACKUP_PASSWORD = 'Test-Removal-2';
  t.after(() => { delete process.env.BACKUP_PASSWORD; });
  const names = ['leaver', 'offline-leaver', 'stayer'];
  for (const name of names) {
    discord.addUser(name, { guilds: [HUB] });
    assert.equal((await post('/api/discord/connect', { name, token: user(name).token })).success, true);
  }
  await join(names, HUB, LOUNGE);
  const { id: roomTask } = await post('/api/voice/rotation/start', { accounts: names, guildId: HUB, channelIds: [LOUNGE, GAMING], intervalMs: HOUR });
  await until(() => !rotations.get(roomTask).running && names.every((name) => rotations.get(roomTask).accountStatus[name]?.ok), 'the rotation of the rooms');
  const statusTask = await startRotation('status', names, ['x', 'y', 'z', 'w']);
  for (const account of names) await post('/api/playing/save', { account, guildId: HUB, channelId: CHAT, steps: [{ button: 'None' }], intervalMs: 60_000 });
  // One of them is saved only, as after a login that failed.
  clients.get('offline-leaver').client.destroy();
  clients.delete('offline-leaver');

  const { cookie } = await open('Test-Removal-2');
  const answer = await remove(['leaver', 'offline-leaver', 'nobody'], cookie);
  assert.deepEqual(answer.results.map(({ name, ok }) => [name, ok]), [['leaver', true], ['offline-leaver', true], ['nobody', false]]);
  assert.equal(answer.saved, true);
  const page = JSON.stringify([await get('/api/dashboard/snapshot'), await get('/api/profile/status'), await get('/api/playing/sessions')]);
  for (const name of ['leaver', 'offline-leaver']) {
    assert.deepEqual([clients.has(name), isSaved(name), playingSessions.has(name)], [false, false, false], name);
    assert.doesNotMatch(page, new RegExp(`"${name}"`), 'nothing on the page names it');
    for (const file of ['automation-tasks.json', 'playing-sessions.json', 'profile-texts.json', 'voice-sessions.json', 'accounts.json', 'failed-tokens.json', 'discord-client-profiles.json']) {
      const saved = path.join(app.DATA_DIR, file);
      if (fs.existsSync(saved)) assert.doesNotMatch(fs.readFileSync(saved, 'utf8'), new RegExp(`"${name}"`), file);
    }
  }
  await until(() => !atDiscord('leaver'), 'the room to be left');
  assert.deepEqual([rotations.get(roomTask).accounts, (await rotationNow(statusTask)).accounts, isSaved('stayer'), clients.has('stayer')], [['stayer'], ['stayer'], true, true]);
  assert.ok(atDiscord('stayer'));

  await server.retryOfflineAccounts();
  assert.equal(clients.has('offline-leaver'), false, 'nothing brings it back');
  assert.equal((await post('/api/discord/connect', { name: 'leaver', token: user('leaver').token })).success, true, 'its token was not touched');
  assert.ok(clients.has('leaver') && isSaved('leaver'));
});

test('an account that is removed while it connects does not come back', async (t) => {
  process.env.BACKUP_PASSWORD = 'Test-Removal-3';
  discord.addUser('late', { guilds: [HUB] });
  assert.equal((await post('/api/discord/connect', { name: 'late', token: user('late').token })).success, true);
  clients.get('late').client.destroy();
  clients.delete('late');
  // The login has begun; Discord's answer takes its time.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const answer = (request) => (request.user === 'late' && request.endpoint === '/users/@me' ? held.then(() => json(200, discord.userPayload(user('late')))) : undefined);
  discord.answers.push(answer);
  t.after(() => { delete process.env.BACKUP_PASSWORD; discord.answers = discord.answers.filter((other) => other !== answer); });
  const connecting = post('/api/discord/connect', { name: 'late', token: user('late').token });
  await until(() => discord.requests.some((request) => request.user === 'late' && request === discord.requests.at(-1)), 'the login to begin');
  const { cookie } = await open('Test-Removal-3');
  assert.equal((await remove(['late'], cookie)).results[0].ok, true);
  release();
  const result = await connecting;
  assert.notEqual(result.success, true);
  assert.deepEqual([clients.has('late'), isSaved('late'), discord.online.has(user('late').id)], [false, false, false]);
});
