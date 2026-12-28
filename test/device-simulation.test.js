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
} = require('../humanBehaviorModule');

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
