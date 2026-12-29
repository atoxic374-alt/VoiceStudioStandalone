'use strict';
// The dashboard without a browser: its files fit together, every text exists in
// both languages, and the page understands what the server says.
const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const scripts = fs.readdirSync(PUBLIC, { recursive: true }).filter((file) => file.endsWith('.js')).map((file) => path.join('public', file));
// early.js runs before the first paint, app.js starts the page.
const modules = scripts.filter((file) => !/(?:early|app)\.js$/.test(file));
const load = (file) => import(pathToFileURL(path.join(ROOT, file)));

const html = read('public/index.html');
const server = read('server.js') + read('mediaTransport.js');
const code = scripts.map(read).join('\n');
const pageCode = scripts.filter((file) => !file.endsWith('messages.js')).map(read).join('\n');
const matches = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);
const missingFrom = (known, wanted) => [...new Set(wanted)].filter((item) => !known.has(item)).sort();

let core;
let i18n;
let messages;
let tasks;
before(async () => {
  [core, i18n, messages, tasks] = await Promise.all(['core', 'i18n', 'messages', 'tasks'].map((name) => load(`public/js/${name}.js`)));
});
// Direction marks keep names and numbers in order; they are not part of a text.
const plain = (text) => text.replace(/[\u2066-\u2069]/g, '');
const inEnglish = (work) => { i18n.setLanguage('en'); try { return work(); } finally { i18n.setLanguage('ar'); } };

test('every module of the page loads and finds what it imports', async () => {
  for (const file of modules) await assert.doesNotReject(load(file), file);
  for (const [, names, from] of read('public/app.js').matchAll(/import \{([^}]+)\} from '\.\/([^']+)'/g)) {
    const exported = await load(`public/${from}`);
    for (const name of names.split(',').map((item) => item.trim())) assert.ok(name in exported, `${from} does not export ${name}`);
  }
});

test('the page has every element, file and icon that is used', () => {
  const ids = matches(html, /\bid="([^"]+)"/g);
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), [], 'an id is used twice');
  const known = new Set(ids);
  assert.deepEqual(missingFrom(known, matches(code, /byId\('([^']+)'\)/g)), [], 'ids used by scripts');
  assert.deepEqual(missingFrom(known, matches(html, /(?:\bfor|aria-labelledby|aria-describedby|aria-controls)="([^"]+)"/g)), [], 'ids used by labels');
  assert.deepEqual(missingFrom(known, [...matches(html, /href="#(i-[^"]+)"/g), ...matches(pageCode, /\bicon(?:\(|: )'([^']+)'/g).map((name) => `i-${name}`)]), [], 'icons');
  for (const file of matches(html, /(?:src|href)="\/?([\w./-]+\.(?:js|css))"/g)) assert.ok(fs.existsSync(path.join(PUBLIC, file)), file);
});

test('the page uses only addresses and live events that the server has', () => {
  const routes = matches(server, /['[](\/api\/[^'\s]+)'/g).map((route) => new RegExp(`^${route.replace(/:\w+/g, '[^/]+')}$`));
  const asked = [...matches(pageCode, /['`](\/api\/[^'`?]+)/g), ...matches(html, /"(\/api\/[^"?]+)/g)].map((address) => address.replace(/\$\{[^}]+\}/g, 'x'));
  assert.ok(asked.length > 30);
  assert.deepEqual(asked.filter((address) => !routes.some((route) => route.test(address))), []);
  const [handlers] = matches(read('public/js/live.js'), /const handlers = \{\n([^]+?)\n\};/g);
  const heard = matches(handlers, /^ {2}'?([\w.-]+)'?: /gm);
  assert.ok(heard.length > 15);
  assert.deepEqual(missingFrom(new Set(matches(server, /(?:emitLive\(|send\(\{ type: )'([^']+)'/g)), heard), []);
});

test('every text of the page exists in Arabic and English', async () => {
  const known = new Set(Object.keys(messages.MESSAGES));
  const written = [...matches(html, /data-i18n(?:-\w+)?="([^"]+)"/g), ...matches(pageCode, /\bt\('([^']+)'/g)];
  const sections = matches(html, /<section id="([^"]+)"/g);
  assert.equal(sections.length, 9);
  // Names that are put together while the page runs.
  const loggedByServer = server.split('\n').flatMap((line) => matches(line, /logPlayingEvent\(((?:(?!, \{).)+)/g)).flatMap((names) => matches(names, /'([^']+)'/g));
  assert.ok(loggedByServer.length > 15);
  const built = {
    section: sections,
    shell: ['connecting', 'live', 'offline'],
    status: ['ready', 'room', 'off', 'reconnecting', 'offline', 'verification'],
    mode: Object.keys(core.VOICE_MODES),
    'playing.event': loggedByServer.filter((name) => !['action.waiting', 'action.completed'].includes(name)),
    'playing.status': ['running', 'starting', 'waiting', 'stopped', 'error'],
    'playing.kind': ['all', 'clicks', 'messages', 'waiting', 'problems'],
    'join.status': ['waiting', 'running', 'done', 'already', 'guest', 'unfinished', 'pending', 'outside', 'failed', 'stopped'],
    'join.step': ['invite', 'join', 'member', 'tag'],
    'join.state': ['idle', 'running', 'waiting', 'done', 'failed', 'skipped'],
    'join.total': ['done', 'guest', 'already', 'unfinished', 'pending', 'failed'], 'join.problem': ['questions', 'rules'],
    commands: ['running', 'done', 'partly', 'failed', 'ignored'],
    'activity.tone': ['all', 'success', 'warn', 'error'],
    'dashboard.sort': ['account', 'server', 'members'],
    mediaLog: ['started', 'failed', 'interrupted'],
    rotation: ['title.bio', 'title.status', 'start.bio', 'start.status'],
    ...Object.fromEntries(['tab', 'note', 'example', 'apply', 'remove', 'removeText'].map((family) => [`nickname.${family}`, matches(html, /data-text-field="([^"]+)"/g)])),
  };
  const wanted = [...written, ...Object.entries(built).flatMap(([family, names]) => names.map((name) => `${family}.${name}`))];
  assert.deepEqual(missingFrom(known, wanted), []);
  for (const [key, texts] of Object.entries(messages.MESSAGES)) {
    assert.equal(texts.length, 2, key);
    assert.ok(texts.every((text) => text.trim()), key);
    const [arabic, english] = texts.map((text) => matches(text, /\{(\w+)\}/g).sort());
    assert.deepEqual(arabic, english, `${key}: the two languages use different values`);
  }
});

test('counts are written correctly in both languages', () => {
  const written = [1, 2, 3, 10, 11, 40, 100, 103].map((number) => plain(i18n.count(number, 'account')));
  assert.deepEqual(written, ['حساب واحد', 'حسابان', '3 حسابات', '10 حسابات', '11 حسابًا', '40 حسابًا', '100 حساب', '103 حسابات']);
  assert.deepEqual(inEnglish(() => [1, 2, 11].map((number) => plain(i18n.count(number, 'account')))), ['1 account', '2 accounts', '11 accounts']);
  for (const noun of Object.keys(messages.COUNTS)) {
    for (let number = 0; number <= 120; number += 1) {
      assert.doesNotMatch(i18n.count(number, noun), /undefined|\{n\}/, `${number} ${noun}`);
      assert.doesNotMatch(inEnglish(() => i18n.count(number, noun)), /undefined|\{n\}/, `${number} ${noun}`);
    }
  }
});

test('numbers keep their unit on the right side in Arabic text', () => {
  assert.equal(i18n.formatBytes(11_878), '\u206611.6 KB\u2069');
  assert.equal(plain(i18n.formatInterval(90_000)), '90 ثانية');
  assert.equal(plain(i18n.formatInterval(7_200_000)), 'ساعتين');
  assert.equal(plain(i18n.formatDuration(3_725_000)), '1:02:05');
});

test('the translated server messages are still what the server says', () => {
  const said = new Set(['stream_full', 'safety_guild_rate_limited']); // what Discord says about a screen share
  for (const line of server.split('\n')) {
    for (const [, , text] of line.matchAll(/(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g)) {
      for (const value of ['7', 'Word']) said.add(text.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, value));
    }
  }
  const { ar, en } = messages.SERVER_MESSAGES;
  const outdated = [...ar, ...en].filter(([pattern]) => ![...said].some((text) => pattern.test(text)));
  assert.deepEqual(outdated.map(([pattern]) => String(pattern)), []);
  assert.deepEqual(ar.filter(([, text]) => !/[\u0600-\u06FF]/.test(text)), []);
  assert.deepEqual(en.filter(([, text]) => /[\u0600-\u06FF]/.test(text)), []);
  assert.equal(i18n.serverText('Voice channel is full'), 'الروم ممتلئ');
  assert.equal(plain(i18n.serverText('This token is already connected as Sara')), 'هذا الحساب مربوط من قبل باسم Sara');
  // A reason inside a message is translated too; anything unknown stays as it is.
  assert.equal(plain(i18n.serverText('Unable to restore saved voice room: Voice channel is full')), 'تعذرت العودة إلى الروم المحفوظ: الروم ممتلئ');
  assert.equal(plain(i18n.serverText('Discord refused the screen share (stream_full)')), 'رفض Discord مشاركة الشاشة: البث ممتلئ');
  assert.equal(i18n.serverText('Something new'), 'Something new');
  assert.equal(inEnglish(() => i18n.serverText('Voice channel is full')), 'Voice channel is full');
  assert.equal(plain(inEnglish(() => i18n.serverText('الروم ممتلئ (5/5)'))), 'The room is full (5/5)');
  // Several accounts, each with its own reason.
  assert.equal(plain(i18n.serverText('sara: Voice channel is full | omar (12): Guild not found in this account')), 'sara: الروم ممتلئ | omar (12): الحساب ليس عضوًا في هذا السيرفر');
});

test('everything the server says about joining a server can be read in English', () => {
  const between = (from, to) => server.slice(server.indexOf(from), server.indexOf(to));
  const joining = between('function joinFailure(', "app.post('/api/ts/join-server'") + between("app.post('/api/ts/join-server'", "app.post('/api/discord/connect'");
  const arabic = joining.split('\n').flatMap((line) => matches(line, /['"`]([^'"`]*[\u0600-\u06FF][^'"`]*)['"`]/g))
    .filter((text) => !text.includes('كابتشا')) // only said by a CAPTCHA service that somebody set up
    .map((text) => text.replace(/\$\{[^}]*\}/g, '7'));
  assert.ok(arabic.length > 20, `${arabic.length} texts found`);
  assert.deepEqual(arabic.filter((text) => /[\u0600-\u06FF]/.test(inEnglish(() => i18n.serverText(text)))), []);
});

test('names from Discord can never become markup', () => {
  assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment/);
  assert.doesNotMatch(html, /\son\w+="/, 'inline handlers are blocked by the security policy');
});

test('names are in the order of the alphabet, whatever stands before their first letter', () => {
  const inOrder = () => i18n.alphabetical(['Room 10', '★★★', 'مجلس', '🎮・ألعاب', 'Room 2', 'إبداع', 'مـجـتـمـع', '│ Boost', 'اخبار', '7up'], (name) => name);
  assert.deepEqual(inOrder(), ['7up', 'إبداع', 'اخبار', '🎮・ألعاب', 'مـجـتـمـع', 'مجلس', '│ Boost', 'Room 2', 'Room 10', '★★★']);
  assert.deepEqual(inEnglish(inOrder), ['7up', '│ Boost', 'Room 2', 'Room 10', 'إبداع', 'اخبار', '🎮・ألعاب', 'مـجـتـمـع', 'مجلس', '★★★']);
});

test('a voice button sets one state and never the opposite one', () => {
  const { VOICE_MODES, modeOf } = core;
  assert.deepEqual(VOICE_MODES.unmute, { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false });
  for (const [mode, flags] of Object.entries(VOICE_MODES)) assert.equal(modeOf(flags), mode);
  assert.equal(modeOf(null), null);
});

test('an account without a connection shows whether it comes back by itself', () => {
  const statusOf = (credentialState) => core.accountStatus({ name: 'sara', id: null, health: { state: 'degraded', credentialState } });
  assert.deepEqual(['connection-failed', 'rate-limited'].map(statusOf), ['reconnecting', 'reconnecting']);
  assert.equal(statusOf('verification-required'), 'verification');
  assert.deepEqual(['connection-refused', 'token-refused', null].map(statusOf), ['offline', 'offline', 'offline']);
});

test('a task shows where the account really is after a manual change', () => {
  const { store } = core;
  const account = (voice) => ({ name: 'sara', id: '1', voice });
  const rotation = { id: 'r', type: 'rotation', guildId: 'g', accounts: ['sara'], accountTargets: { sara: 'lounge' }, manualHolds: { sara: { at: 1 } }, accountNextAt: { sara: 5 } };
  store.clients = [account({ guildId: 'g', channelId: 'music', channelName: 'Music', selfMute: true })];
  assert.deepEqual(tasks.accountInTask(rotation, 'sara'), { paused: false, held: true, nextAt: 5, error: '', now: 'Music' });
  assert.equal(tasks.accountInTask({ ...rotation, type: 'cycle', states: [] }, 'sara').now, 'Mute');
  store.clients = [account(null)];
  assert.equal(tasks.accountInTask(rotation, 'sara').now, i18n.t('task.outside'));
  store.clients = [{ name: 'sara', id: null, voice: null }];
  assert.equal(tasks.accountInTask(rotation, 'sara').now, i18n.t('status.offline'));
  store.clients = [];
});

test('the error of a task goes away once the account is where the task wants it', () => {
  const { store, VOICE_MODES } = core;
  const failed = (error) => ({ accountStatus: { sara: { name: 'sara', ok: false, error } } });
  const rotation = { id: 'r', type: 'rotation', guildId: 'g', accounts: ['sara'], channels: ['music', 'lounge'], ...failed('Voice channel is full') };
  const cycle = { id: 'c', type: 'cycle', guildId: 'g', accounts: ['sara'], states: [VOICE_MODES.mute, VOICE_MODES.cam], accountPendingStateIdx: { sara: 1 }, ...failed('Camera failed') };
  const errorIn = (task, voice, id = '1') => {
    store.clients = [{ name: 'sara', id, voice: voice && { guildId: 'g', ...voice } }];
    return tasks.accountInTask(task, 'sara').error;
  };
  assert.equal(errorIn(rotation, null), 'Voice channel is full');
  assert.equal(errorIn(rotation, { channelId: 'staff' }), 'Voice channel is full');
  assert.equal(errorIn(rotation, { channelId: 'lounge' }), '');
  assert.equal(errorIn({ ...rotation, pausedAccounts: ['sara'] }, null), '');
  assert.equal(errorIn({ ...rotation, manualHolds: { sara: { at: 1 } } }, null), '');
  assert.equal(errorIn(cycle, { channelId: 'music', ...VOICE_MODES.mute }), 'Camera failed');
  assert.equal(errorIn(cycle, { channelId: 'music', ...VOICE_MODES.cam }), '');
  const outside = { ...cycle, ...failed('Account is not currently in a voice channel') };
  assert.equal(errorIn(outside, null), 'Account is not currently in a voice channel');
  assert.equal(errorIn(outside, { channelId: 'music', ...VOICE_MODES.mute }), '');
  const offline = { ...rotation, ...failed('Account is not connected') };
  assert.equal(errorIn(offline, null, null), 'Account is not connected');
  assert.equal(errorIn(offline, null), '', 'it is connected again');
  store.clients = [];
});
test('a room lists the accounts that may enter it', () => {
  const { store } = core;
  const entry = (account, rooms) => ({ account, guildId: 'g', guildName: 'Hub', voiceChannels: rooms.map(([id, members]) => ({ id, name: id, members, userLimit: 0 })) });
  store.catalog = [entry('sara', [['lounge', 1], ['staff', 0]]), entry('omar', [['lounge', 2]])];
  assert.deepEqual(core.roomList('g').map(({ id, accounts, members }) => [id, accounts, members]), [['lounge', ['sara', 'omar'], 2], ['staff', ['sara'], 0]]);
  assert.deepEqual(core.roomList('g', ['omar']).map(({ id }) => id), ['lounge']);
  assert.deepEqual(core.guildList().map((guild) => [guild.name, [...guild.accounts.keys()]]), [['Hub', ['sara', 'omar']]]);
  store.catalog = [];
});
