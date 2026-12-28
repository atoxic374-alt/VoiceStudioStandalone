'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createHumanBehaviorSuite,
  PROFILE_CATALOG,
  buildHeadersForProfile,
  logNormalDelay,
  normalizeAccountKey,
  cookiesFromResponse,
  isReservedAccountName,
  fetchDiscordWebCookies,
  loadCatalogOverride,
} = require('../humanBehaviorModule');
const { applyFetchedVersionsToCatalog } = require('../scripts/update-device-catalog');

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('renaming onto a name that already has a device keeps that account\'s session and cookies', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-rename-') });
  suite.profiles.makeClientOptions('alice', {}, {});
  suite.profiles.updateAccountSessionId('alice', 'SESSION-ALICE');
  suite.profiles.updateAccountCookies('alice', { __dcfduid: 'DUID-ALICE' });
  suite.profiles.makeClientOptions('bob', {}, {});
  suite.profiles.updateAccountSessionId('bob', 'SESSION-BOB');
  suite.profiles.updateAccountCookies('bob', { __dcfduid: 'DUID-BOB' });
  const bobDevice = { ...suite.profiles.profiles[normalizeAccountKey('bob')] };

  suite.renameAccount('alice', 'bob');

  const bobSummary = suite.profiles.getAccountContextSummary('bob');
  assert.equal(suite.profiles.profiles[normalizeAccountKey('bob')].browserUserAgent, bobDevice.browserUserAgent);
  assert.equal(bobSummary.sessionId, 'SESSION-BOB');
  const bobCtx = suite.profiles._ensureContextStore().contexts[normalizeAccountKey('bob')];
  assert.equal(bobCtx.cookies.__dcfduid, 'DUID-BOB');
  assert.equal(suite.profiles._ensureContextStore().contexts[normalizeAccountKey('alice')], undefined);
});

test('renaming onto a free name moves the session with the device', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-free-') });
  suite.profiles.makeClientOptions('carol', {}, {});
  suite.profiles.updateAccountSessionId('carol', 'SESSION-CAROL');
  suite.renameAccount('carol', 'carol-two');
  assert.equal(suite.profiles.getAccountContextSummary('carol-two').sessionId, 'SESSION-CAROL');
});

test('Firefox and Safari profiles clear Sec-CH-UA the way the library expects, and send none of it', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-headers-') });
  for (const id of ['linux-firefox-133', 'macos-safari-18']) {
    const opts = suite.profiles.makeClientOptions(`acct-${id}`, {}, { profileId: id });
    // discord.js-selfbot-v13 deletes undefined headers before sending (APIRequest.js).
    const sent = Object.fromEntries(Object.entries(opts.http.headers).filter(([, value]) => value !== undefined));
    assert.ok(Object.keys(sent).every((name) => !name.toLowerCase().startsWith('sec-ch-ua')), `${id}: no sec-ch-ua on the wire`);
    assert.equal(new Headers(sent).get('sec-ch-ua'), null);
  }
  const plain = buildHeadersForProfile(PROFILE_CATALOG.find((p) => p.id === 'linux-firefox-133'), { X: undefined });
  assert.equal('X' in plain, true);
});

test('catalog: Windows 11 ids are gone and Firefox reports no architecture as OS version', () => {
  const ids = PROFILE_CATALOG.map((p) => p.id);
  assert.ok(!ids.some((id) => id.startsWith('win11')));
  assert.ok(ids.includes('win10-chrome-131'));
  const firefox = PROFILE_CATALOG.find((p) => p.id === 'linux-firefox-133');
  assert.notEqual(firefox.osVersion, 'x86_64');
});

test('the daily rhythm follows the device time zone, not the server clock', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-tz-') });
  const sim = suite.simulator;
  suite.profiles.makeClientOptions('erin', {}, {});
  const state = sim._getAccountState('erin');
  state.phaseShiftHours = 0;
  state.activityFactor = 1;
  const instant = new Date('2026-12-28T07:00:00Z'); // 02:00 in New York, 16:00 in Tokyo
  assert.equal(sim.getCircadianMultiplier('erin', instant, 'America/New_York'), 1.55);
  assert.equal(sim.getCircadianMultiplier('erin', instant, 'Asia/Tokyo'), 0.98);
  // The account's own device zone is used when no zone is passed.
  suite.profiles.profiles[normalizeAccountKey('erin')].timezone = 'America/New_York';
  assert.equal(sim.getCircadianMultiplier('erin', instant), 1.55);
});

test('log-normal delays are redrawn inside their limits instead of piling onto them', () => {
  const samples = [];
  for (let i = 0; i < 20000; i += 1) samples.push(logNormalDelay(2600, 0.35, 1400, 3800));
  assert.ok(samples.every((v) => v >= 1400 && v <= 3800));
  const atLimit = samples.filter((v) => v === 1400 || v === 3800).length / samples.length;
  assert.ok(atLimit < 0.02, `share at the limits ${atLimit}`);
});

test('the given step length is the base of the pause', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-base-') });
  const sim = suite.simulator;
  sim.getCircadianMultiplier = () => 1;
  sim.getSessionFatigueMultiplier = () => 1;
  const draws = [];
  for (let i = 0; i < 4000; i += 1) draws.push(sim.stepDelayMs('frank', 'joinStep', 3000));
  draws.sort((a, b) => a - b);
  const median = draws[draws.length >> 1];
  assert.ok(median > 2500 && median < 3500, `median ${median}`);
});

test('the rhythm of an account survives a restart', (t) => {
  const dir = tempDir(t, 'dev-sim-rhythm-');
  const first = createHumanBehaviorSuite({ dataDir: dir });
  first.profiles.makeClientOptions('gina', {}, {});
  const started = Date.now() - 50 * 60000;
  first.simulator._getAccountState('gina').sessionStartedAt = started;
  first.simulator.stepDelayMs('gina', 'onStep', 800);
  first.simulator._persistRhythm('gina', first.simulator._getAccountState('gina'));
  first.simulator.forgetAccount('gina');

  const second = createHumanBehaviorSuite({ dataDir: dir });
  second.profiles.makeClientOptions('gina', {}, {});
  const restored = second.simulator._getAccountState('gina');
  assert.ok(Math.abs(restored.sessionStartedAt - started) < 1000, 'session start must be restored');
});

test('names are hashed into keys, and a key passes through unchanged', () => {
  assert.match(normalizeAccountKey('alice'), /^[a-f0-9]{16}$/);
  assert.equal(normalizeAccountKey('0123456789abcdef'), '0123456789abcdef');
});

test('a name of the key shape is reserved, so it can never share the device of an unnamed account', (t) => {
  assert.equal(isReservedAccountName('0123456789abcdef'), true);
  assert.equal(isReservedAccountName(' ABCDEF0123456789 '), true);
  assert.equal(isReservedAccountName('alice'), false);
  assert.equal(isReservedAccountName('0123456789abcde'), false);
  // An unnamed account's device stays on its own key, and a named one on its own.
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-reserved-') });
  const unnamedKey = '0123456789abcdef';
  suite.profiles.makeClientOptions(unnamedKey, {}, {});
  assert.ok(suite.profiles.profiles[unnamedKey]);
  assert.equal(suite.profiles.profiles[normalizeAccountKey('alice')], undefined);
});

test('the web page sets the Discord cookies, and only the cookies it actually sends are kept', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { headers: { getSetCookie: () => ['__dcfduid=web-duid; Path=/', '__sdcfduid=web-sduid; Path=/'] } };
  };
  const profile = PROFILE_CATALOG.find((entry) => entry.id === 'win10-chrome-131');
  const cookies = await fetchDiscordWebCookies(profile, { fetchImpl: fakeFetch });
  assert.deepEqual(cookies, { __dcfduid: 'web-duid', __sdcfduid: 'web-sduid' });
  assert.equal(calls[0].url, 'https://discord.com/login');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers['sec-fetch-mode'], 'navigate');
  assert.equal(calls[0].init.headers['User-Agent'], profile.browserUserAgent);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.headers['x-super-properties'], undefined);

  const silent = await fetchDiscordWebCookies(profile, { fetchImpl: async () => ({ headers: { getSetCookie: () => [] } }) });
  assert.deepEqual(silent, {});
  const failing = await fetchDiscordWebCookies(profile, { fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual(failing, {});
  // The desktop profile's page load is not simulated (not verified), so it asks for no cookies here.
  const desktop = PROFILE_CATALOG.find((entry) => entry.id === 'win10-discord-130');
  assert.deepEqual(await fetchDiscordWebCookies(desktop, { fetchImpl: fakeFetch }), {});
  assert.equal(calls.length, 1);
});

test('cookies stored for an account are sent on its API calls', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-cookie-header-') });
  suite.profiles.updateAccountCookies('quinn', { __dcfduid: 'DUID-Q', __sdcfduid: 'SDUID-Q' });
  const opts = suite.profiles.makeClientOptions('quinn', {}, {});
  assert.equal(opts.http.headers.Cookie, '__dcfduid=DUID-Q; __sdcfduid=SDUID-Q');
});

test('rhythm changes inside the save window reach the file on flush, and at most one write waits', (t) => {
  const dir = tempDir(t, 'dev-sim-flush-');
  const file = path.join(dir, 'discord-client-profiles.json');
  const suite = createHumanBehaviorSuite({ dataDir: dir });
  suite.profiles.makeClientOptions('hana', {}, {});
  suite.simulator.stepDelayMs('hana', 'onStep', 800);
  const key = normalizeAccountKey('hana');
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).profiles[key].rhythm;
  const written = onDisk();
  assert.ok(written, 'the first change is written at once');

  const state = suite.simulator._getAccountState('hana');
  state.lastStepAt = Date.now() - 1000;
  suite.simulator._persistRhythm('hana', state);
  assert.equal(onDisk().lastStepAt, written.lastStepAt, 'inside the window the file is not rewritten yet');
  assert.equal(suite.simulator._rhythmDirty, true);

  assert.equal(suite.flushRhythm(), true);
  assert.equal(onDisk().lastStepAt, state.lastStepAt);
  assert.equal(suite.flushRhythm(), false, 'nothing is written twice');
  suite.simulator.forgetAccount('hana');
});

test('an account without a device gets the time zone of its device, not the server clock', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-tz-') });
  const zone = suite.simulator._timeZoneFor('nodevice-yet');
  assert.ok(zone, 'a time zone is always known');
  assert.equal(zone, suite.profiles.profiles[normalizeAccountKey('nodevice-yet')].timezone);
});

test('a device from an older catalog gets new version fields only; its identity stays', (t) => {
  const dir = tempDir(t, 'dev-sim-refresh-');
  const entry = (userAgent) => ({
    id: 'test-chrome', os: 'Windows', osVersion: '10', browser: 'Chrome', browserVersion: '1.0.0.0',
    browserUserAgent: userAgent, clientBuildNumber: 1000, locale: 'de-DE', timezone: 'Europe/Berlin',
    releaseChannel: 'stable', platform: 'Desktop', device: '',
  });
  const old = createHumanBehaviorSuite({ dataDir: dir, catalog: [entry('UA-OLD')], catalogRevision: 1 });
  const before = { ...old.profiles.getOrCreateProfile('ina') };
  assert.equal(before.catalogRevision, 1);
  assert.equal(old.profiles.devicesFromOlderCatalog().length, 0);

  const updated = createHumanBehaviorSuite({ dataDir: dir, catalog: [entry('UA-NEW')], catalogRevision: 2 });
  assert.equal(updated.profiles.devicesFromOlderCatalog().length, 1);
  const after = updated.profiles.getOrCreateProfile('ina');
  assert.equal(after.browserUserAgent, 'UA-NEW');
  assert.equal(after.catalogRevision, 2);
  assert.equal(after.timezone, before.timezone);
  assert.equal(after.locale, before.locale);
  assert.equal(after.os, before.os);
  assert.equal(after.profileId, before.profileId);
  assert.equal(updated.profiles.devicesFromOlderCatalog().length, 0);
});

test('the catalog reports whether its values were checked, and how old the check is', (t) => {
  const unverified = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-status-a-') }).profiles.catalogStatus();
  assert.equal(unverified.unverified, true);
  assert.equal(unverified.ageDays, null);
  const dated = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-status-b-'), catalogReviewedAt: '2026-01-01' });
  const status = dated.profiles.catalogStatus(Date.parse('2026-01-11T12:00:00Z'));
  assert.equal(status.unverified, false);
  assert.equal(status.ageDays, 10);
});

test('a catalog file replaces the built-in catalog only when it has usable entries', (t) => {
  const dir = tempDir(t, 'dev-sim-catalog-file-');
  const file = path.join(dir, 'device-catalog.json');
  const warnings = [];
  assert.deepEqual(loadCatalogOverride(file, (m) => warnings.push(m)), {});

  fs.writeFileSync(file, JSON.stringify({ revision: 7, reviewedAt: '2026-12-01', catalog: [{ id: 'a', os: 'Linux', browser: 'Firefox', browserUserAgent: 'UA' }, { broken: true }] }));
  const loaded = loadCatalogOverride(file, (m) => warnings.push(m));
  assert.equal(loaded.catalogRevision, 7);
  assert.equal(loaded.catalogReviewedAt, '2026-12-01');
  assert.deepEqual(loaded.catalog.map((item) => item.id), ['a']);

  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(loadCatalogOverride(file, (m) => warnings.push(m)), {});
  fs.writeFileSync(file, JSON.stringify({ catalog: [] }));
  assert.deepEqual(loadCatalogOverride(file, (m) => warnings.push(m)), {});
  assert.equal(warnings.length, 2);
});

test('Discord cookies are read from Set-Cookie headers', () => {
  const response = {
    headers: {
      getSetCookie: () => [
        '__dcfduid=abc123; Max-Age=31536000; Path=/',
        '__sdcfduid=def456; Path=/',
        'other=1; Path=/',
      ],
    },
  };
  assert.deepEqual(cookiesFromResponse(response), { __dcfduid: 'abc123', __sdcfduid: 'def456' });
  assert.deepEqual(cookiesFromResponse({}), {});
});

test('renaming onto a name that already has a device on disk keeps that account\'s saved rhythm', (t) => {
  const dir = tempDir(t, 'dev-sim-rename-rhythm-');
  const first = createHumanBehaviorSuite({ dataDir: dir });
  first.profiles.makeClientOptions('bob', {}, {});
  const bobStarted = Date.now() - 90 * 60000;
  first.simulator._getAccountState('bob').sessionStartedAt = bobStarted;
  first.simulator.stepDelayMs('bob', 'onStep', 800);
  first.simulator._persistRhythm('bob', first.simulator._getAccountState('bob'));
  first.flushRhythm();

  // Simulate a restart where bob's rhythm is on disk but not yet loaded into memory.
  const second = createHumanBehaviorSuite({ dataDir: dir });
  second.profiles.makeClientOptions('alice', {}, {});
  const aliceStarted = Date.now() - 5 * 60000;
  second.simulator._getAccountState('alice').sessionStartedAt = aliceStarted;

  second.renameAccount('alice', 'bob');

  const bobAfter = second.simulator._getAccountState('bob');
  assert.ok(Math.abs(bobAfter.sessionStartedAt - bobStarted) < 1000, 'bob must keep his own saved rhythm');
});

test('a device whose profileId is missing from a newer catalog keeps its old catalogRevision', (t) => {
  const dir = tempDir(t, 'dev-sim-missing-entry-');
  const entryA = {
    id: 'entry-a', os: 'Windows', osVersion: '10', browser: 'Chrome', browserVersion: '1.0.0.0',
    browserUserAgent: 'UA-A', clientBuildNumber: 1000, locale: 'en-US', timezone: 'UTC',
    releaseChannel: 'stable', platform: 'Desktop', device: '',
  };
  const entryB = { ...entryA, id: 'entry-b', browserUserAgent: 'UA-B' };

  const old = createHumanBehaviorSuite({ dataDir: dir, catalog: [entryA], catalogRevision: 1 });
  old.profiles.getOrCreateProfile('zoe');

  const replaced = createHumanBehaviorSuite({ dataDir: dir, catalog: [entryB], catalogRevision: 2 });
  const after = replaced.profiles.getOrCreateProfile('zoe');
  assert.equal(after.catalogRevision, 1);
  assert.equal(replaced.profiles.devicesFromOlderCatalog().length, 1);
});

test('browser catalog matches late-2026 versions and skips the legacy pre-DAVE desktop profile on random picks', (t) => {
  const edge = PROFILE_CATALOG.find((p) => p.id === 'win10-edge-131');
  const firefox = PROFILE_CATALOG.find((p) => p.id === 'linux-firefox-133');
  const safari = PROFILE_CATALOG.find((p) => p.id === 'macos-safari-18');
  const desktop = PROFILE_CATALOG.find((p) => p.id === 'win10-discord-130');

  assert.equal(edge.browserVersion, '159.0.4402.78');
  assert.match(edge.browserUserAgent, /Edg\/159\.0\.0\.0/);
  assert.equal(firefox.browserVersion, '162.0.2');
  assert.match(firefox.browserUserAgent, /Firefox\/162\.0/);
  assert.equal(safari.browserVersion, '27.0');
  assert.equal(safari.osVersion, '27.3.1');
  assert.match(safari.browserUserAgent, /Version\/27\.0/);
  assert.equal(desktop.selectable, false);

  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-selectable-') });
  for (let i = 0; i < 60; i += 1) {
    const profile = suite.profiles.getOrCreateProfile(`user-${i}`);
    assert.notEqual(profile.profileId, 'win10-discord-130', 'random pick must skip pre-DAVE desktop profile');
    assert.equal('selectable' in profile, false);
  }
  // Explicit profileId lookup still resolves the legacy desktop entry for existing stored devices.
  const explicit = suite.profiles.getOrCreateProfile('legacy-explicit', { profileId: 'win10-discord-130' });
  assert.equal(explicit.profileId, 'win10-discord-130');
  assert.equal('selectable' in explicit, false);
});

test('catalog updater merges fetched browser versions and build number without touching identity or legacy desktop entries', () => {
  const desktopBefore = PROFILE_CATALOG.find((p) => p.id === 'win10-discord-130');
  const { catalog, changed } = applyFetchedVersionsToCatalog(PROFILE_CATALOG, {
    chromeWin: '161.0.9000.1',
    chromeMac: '161.0.9000.2',
    edgeWin: '160.0.4500.10',
    firefox: '163.0.1',
    discordBuildNumber: 705000,
  });
  assert.equal(changed, true);

  const chromeWin = catalog.find((p) => p.id === 'win10-chrome-131');
  assert.equal(chromeWin.browserVersion, '161.0.9000.1');
  assert.match(chromeWin.browserUserAgent, /Chrome\/161\.0\.0\.0/);
  assert.equal(chromeWin.clientBuildNumber, 705000);
  assert.equal(chromeWin.locale, 'en-US');
  assert.equal(chromeWin.timezone, 'America/New_York');

  const edge = catalog.find((p) => p.id === 'win10-edge-131');
  assert.equal(edge.browserVersion, '160.0.4500.10');
  assert.match(edge.browserUserAgent, /Edg\/160\.0\.0\.0/);

  const firefox = catalog.find((p) => p.id === 'linux-firefox-133');
  assert.equal(firefox.browserVersion, '163.0.1');
  assert.match(firefox.browserUserAgent, /Firefox\/163\.0/);

  const desktopAfter = catalog.find((p) => p.id === 'win10-discord-130');
  assert.deepEqual(desktopAfter, desktopBefore);

  const noop = applyFetchedVersionsToCatalog(catalog, {
    chromeWin: '161.0.9000.1',
    chromeMac: '161.0.9000.2',
    edgeWin: '160.0.4500.10',
    firefox: '163.0.1',
    discordBuildNumber: 705000,
  });
  assert.equal(noop.changed, false);
});

test('WebSocket handshake headers include Accept-Language matching the device locale', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'dev-sim-ws-lang-') });
  const opts = suite.profiles.makeClientOptions('ws-acct', {}, { profileId: 'win10-edge-131' });
  assert.equal(opts.ws.headers['Accept-Language'], opts.http.headers['accept-language']);
});

