'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// The server reads its data folder once, when it is loaded: give it one of its own.
const SERVER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-fixes-server-'));
process.on('exit', () => fs.rmSync(SERVER_DATA, { recursive: true, force: true }));
Object.assign(process.env, { DATA_DIR: SERVER_DATA, VOICE_STUDIO_DISABLE_AUTH: 'true' });

const {
  createHumanBehaviorSuite,
  PROFILE_CATALOG,
  normalizeAccountKey,
  cookiesFromResponse,
  mergeCookieHeader,
  catalogVersionWarning,
  catalogVersionAgeDays,
} = require('../humanBehaviorModule');
const { safeAccountName, warmUpDiscordCookies } = require('../server');

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the cookies of a page response are read from every Set-Cookie line', () => {
  const response = {
    headers: {
      getSetCookie: () => [
        '__dcfduid=page-duid-1; Path=/; Domain=.discord.com; Secure; HttpOnly',
        '__sdcfduid=page-sduid-1; Path=/; Secure',
        'unrelated=ignored; Path=/',
      ],
    },
  };
  assert.deepEqual(cookiesFromResponse(response), { __dcfduid: 'page-duid-1', __sdcfduid: 'page-sduid-1' });
});

test('a cookie that is set again replaces the old value, and the others stay', () => {
  assert.equal(
    mergeCookieHeader('__dcfduid=old; theme=dark', { __dcfduid: 'new', __sdcfduid: 'x' }),
    '__dcfduid=new; theme=dark; __sdcfduid=x'
  );
  assert.equal(mergeCookieHeader('', { __dcfduid: 'only' }), '__dcfduid=only');
  assert.equal(mergeCookieHeader('a=1', {}), 'a=1');
});

test('warm-up loads the login page, keeps its cookies, and the next request sends them', async (t) => {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return new Response('<html></html>', { headers: { 'set-cookie': '__dcfduid=page-duid; Path=/; Secure' } });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const first = await warmUpDiscordCookies('warm-up-account');
  assert.equal(first.__dcfduid, 'page-duid');
  assert.equal(requests[0].url, 'https://discord.com/login');
  assert.equal(requests[0].init.redirect, 'manual');
  assert.ok(requests[0].init.signal, 'the page request has a timeout');
  assert.ok(!Object.keys(requests[0].init.headers).some((name) => /^(authorization|x-super-properties)$/i.test(name)),
    'a page load carries no API auth or super properties');

  await warmUpDiscordCookies('warm-up-account');
  assert.match(requests[1].init.headers.Cookie, /__dcfduid=page-duid/);
});

test('warm-up gives up quietly when the page cannot be loaded', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network down'); };
  t.after(() => { globalThis.fetch = realFetch; });
  assert.deepEqual(await warmUpDiscordCookies('offline-account'), {});
});

test('a name with the shape of a key gets a suffix, and no other name changes', () => {
  assert.equal(safeAccountName('0123456789abcdef'), '0123456789abcdef account');
  assert.equal(safeAccountName('ABCDEF0123456789'), 'ABCDEF0123456789 account');
  assert.equal(safeAccountName('  Alice  '), 'Alice');
  assert.equal(safeAccountName('0123456789abcde'), '0123456789abcde', '15 hex characters is not a key');
  assert.equal(safeAccountName(''), '');
  assert.equal(safeAccountName(undefined), '');
});

test('a suffixed name never reaches the key that an unnamed account of that hex value would have', () => {
  const hex = '0123456789abcdef';
  assert.equal(normalizeAccountKey(hex), hex, 'internal keys still pass through unchanged');
  assert.notEqual(normalizeAccountKey(safeAccountName(hex)), hex);
});

test('a clean shutdown writes the rhythm of the last seconds', (t) => {
  const dataDir = tempDir(t, 'identity-rhythm-');
  const suite = createHumanBehaviorSuite({ dataDir });
  suite.profiles.makeClientOptions('rhythm-account', {}, {});
  const state = suite.simulator._getAccountState('rhythm-account');
  state.lastStepAt = 1_700_000_123_000;
  state.sessionStartedAt = 1_700_000_000_000;
  state.savedAt = Date.now(); // a write just happened, so the throttle would skip this one

  suite.simulator.flushRhythms();

  const reopened = createHumanBehaviorSuite({ dataDir });
  const restored = reopened.simulator._getAccountState('rhythm-account');
  assert.equal(restored.lastStepAt, 1_700_000_123_000);
  assert.equal(restored.sessionStartedAt, 1_700_000_000_000);
});

test('an account without a device follows the zone its device would get, not null', (t) => {
  const suite = createHumanBehaviorSuite({ dataDir: tempDir(t, 'identity-tz-') });
  const zone = suite.simulator._timeZoneFor('no-device-yet');
  assert.ok(zone, 'there is a zone');
  assert.ok(PROFILE_CATALOG.some((profile) => profile.timezone === zone));
  suite.profiles.makeClientOptions('no-device-yet', {}, {});
  assert.equal(suite.simulator._timeZoneFor('no-device-yet'), zone);
});

test('a saved device gets the versions of its catalog entry, and keeps its identity', (t) => {
  const dataDir = tempDir(t, 'identity-refresh-');
  const first = createHumanBehaviorSuite({ dataDir });
  first.profiles.makeClientOptions('stale-device', {}, {});
  const record = first.profiles.profiles[normalizeAccountKey('stale-device')];
  const entry = PROFILE_CATALOG.find((profile) => profile.id === record.profileId);
  record.browserVersion = '120.0.0.0';
  record.browserUserAgent = 'OLD-USER-AGENT';
  first.profiles._save();

  const reopened = createHumanBehaviorSuite({ dataDir });
  const refreshed = reopened.profiles.getOrCreateProfile('stale-device');
  assert.equal(refreshed.profileId, entry.id);
  assert.equal(refreshed.browserVersion, entry.browserVersion);
  assert.equal(refreshed.browserUserAgent, entry.browserUserAgent);
  assert.equal(refreshed.timezone, entry.timezone, 'the place of the device does not change');
});

test('a saved device whose catalog entry was retired gets a current device, with its rhythm kept', (t) => {
  const dataDir = tempDir(t, 'identity-retired-');
  const first = createHumanBehaviorSuite({ dataDir });
  first.profiles.makeClientOptions('retired-device', {}, {});
  const key = normalizeAccountKey('retired-device');
  const record = first.profiles.profiles[key];
  const createdAt = record.createdAt;
  record.profileId = 'retired-device-id';
  record.rhythm = { sessionStartedAt: 1, lastStepAt: 2 };
  first.profiles._save();

  const reopened = createHumanBehaviorSuite({ dataDir });
  const refreshed = reopened.profiles.getOrCreateProfile('retired-device');
  assert.ok(PROFILE_CATALOG.some((profile) => profile.id === refreshed.profileId));
  assert.equal(refreshed.keyHash, key);
  assert.equal(refreshed.createdAt, createdAt);
  assert.deepEqual(refreshed.rhythm, { sessionStartedAt: 1, lastStepAt: 2 });
  assert.ok(refreshed.deviceRefreshedAt);
});

test('the catalog versions can be set from the environment without editing the code', () => {
  const module = path.join(__dirname, '..', 'humanBehaviorModule.js');
  const out = execFileSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(module)}).PROFILE_CATALOG[0].browserUserAgent)`], {
    env: { ...process.env, SIM_CHROME_VERSION: '140.0.7339.80' },
    encoding: 'utf8',
  });
  assert.match(out, /Chrome\/140\.0\.0\.0 Safari/);
});

test('old hand-written versions are reported after the limit, and not before', () => {
  assert.equal(catalogVersionWarning(Date.parse('2026-12-28T00:00:00Z')), null);
  assert.equal(catalogVersionAgeDays(Date.parse('2026-12-27T12:00:00Z')), 0);
  assert.match(catalogVersionWarning(Date.parse('2027-06-01T00:00:00Z')), /Device versions were last set \d+ days ago/);
});
