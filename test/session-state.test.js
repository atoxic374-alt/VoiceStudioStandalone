'use strict';
// The cookies and session_id of an account live in one object in memory. Changes are
// visible at once, requests wait for a refresh in progress, and the file is written
// in the background without making a request wait for the disk.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AccountSessionContextStore, createHumanBehaviorSuite } = require('../humanBehaviorModule');

/** A stand-in for the copy of an answer that the library hands over. */
const answer = (...cookies) => ({ headers: { getSetCookie: () => cookies } });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Stored under a hash of the name, so the test reads the one entry the file holds.
const onlyContext = (saved) => Object.values(saved.contexts)[0];

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-state-'));
  const file = path.join(dir, 'account-session-contexts.json');
  return { store: new AccountSessionContextStore({ contextFilePath: file }), file, dir };
}

describe('account session state', () => {
  test('a cookie change is in memory at once and raises the revision', () => {
    const { store } = freshStore();
    const before = store.liveState('Alice');
    assert.equal(before.cookieHeader, '');
    assert.equal(before.revision, 0);

    store.updateContext('Alice', { cookies: { __dcfduid: 'd1' } });
    const after = store.liveState('Alice');
    assert.equal(after.cookieHeader, '__dcfduid=d1');
    assert.equal(after.revision, 1);

    store.updateContext('Alice', { cookies: { __sdcfduid: 's1' } });
    assert.equal(store.liveState('Alice').cookieHeader, '__dcfduid=d1; __sdcfduid=s1');
    assert.equal(store.liveState('Alice').revision, 2);
  });

  test('a session_id change is in memory at once and raises the revision', () => {
    const { store } = freshStore();
    store.updateContext('Alice', { sessionId: 'session-1' });
    assert.equal(store.liveState('Alice').sessionId, 'session-1');
    assert.equal(store.liveState('Alice').revision, 1);
    store.updateContext('Alice', { sessionId: 'session-2' });
    assert.equal(store.liveState('Alice').sessionId, 'session-2');
    assert.equal(store.liveState('Alice').revision, 2);
  });

  test('the file is written in the background, after the change is already in memory', async () => {
    const { store, file } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'd1' } });
    // Nothing has touched the disk yet: the change did not wait for it.
    assert.equal(fs.existsSync(file), false);
    assert.equal(store.liveState('Alice').cookieHeader, '__dcfduid=d1');

    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onlyContext(saved).cookies.__dcfduid, 'd1');
  });

  test('many changes in a row are written together and the file ends with the last one', async () => {
    const { store, file } = freshStore();
    for (let i = 1; i <= 20; i += 1) store.updateContext('Alice', { cookies: { __dcfduid: `d${i}` } });
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onlyContext(saved).cookies.__dcfduid, 'd20');
  });

  test('flushSync writes the state at once, for shutdown', () => {
    const { store, file } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'at-exit' } });
    store.flushSync();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onlyContext(saved).cookies.__dcfduid, 'at-exit');
  });

  test('two requests during a refresh both wait, and both send the new values', async () => {
    const { store } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'old' } });

    const refresh = store.beginRefresh('Alice', async () => {
      await delay(30);
      store.updateContext('Alice', { cookies: { __dcfduid: 'new' } });
    });

    // A request that does not wait would read the old value: that is what the gate prevents.
    assert.equal(store.liveState('Alice').cookieHeader, '__dcfduid=old');

    const sent = [];
    const request = async () => {
      await store.waitForRefresh('Alice');
      sent.push(store.liveState('Alice').cookieHeader);
    };
    await Promise.all([request(), request()]);
    await refresh;

    assert.deepEqual(sent, ['__dcfduid=new', '__dcfduid=new']);
    assert.equal(store.refreshing.size, 0);
  });

  test('a second refresh of the same account joins the one running and does not start again', async () => {
    const { store } = freshStore();
    let runs = 0;
    const work = async () => { runs += 1; await delay(20); };
    const first = store.beginRefresh('Alice', work);
    const second = store.beginRefresh('Alice', work);
    assert.equal(first, second);
    await first;
    assert.equal(runs, 1);
  });

  test('a failed refresh does not block the requests after it', async () => {
    const { store } = freshStore();
    const failing = store.beginRefresh('Alice', async () => { throw new Error('page unreachable'); });
    await assert.rejects(failing, /page unreachable/);
    await store.waitForRefresh('Alice');
    assert.equal(store.refreshing.size, 0);
  });

  test('refreshes of different accounts do not wait for each other', async () => {
    const { store } = freshStore();
    store.beginRefresh('Alice', () => delay(200));
    const started = Date.now();
    await store.waitForRefresh('Bob');
    assert.ok(Date.now() - started < 100, 'Bob must not wait for Alice');
  });

  test('a session_id is kept in memory only and never written to the file', async () => {
    const { store, file } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'd1' }, sessionId: 'gateway-1' });
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onlyContext(saved).sessionId, undefined);
    assert.equal(onlyContext(saved).cookies.__dcfduid, 'd1');
    assert.equal(store.liveState('Alice').sessionId, 'gateway-1');
  });

  test('clearing the session_id clears it in memory and raises the revision', () => {
    const { store } = freshStore();
    store.setSessionId('Alice', 'gateway-1');
    const before = store.liveState('Alice').revision;
    store.setSessionId('Alice', null);
    assert.equal(store.liveState('Alice').sessionId, null);
    assert.equal(store.liveState('Alice').revision, before + 1);
    // Setting the same value again changes nothing.
    store.setSessionId('Alice', null);
    assert.equal(store.liveState('Alice').revision, before + 1);
  });

  test('a session_id saved by an older version is dropped when the file is loaded', () => {
    const { store, file, dir } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'd1' } });
    store.flushSync();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    onlyContext(saved).sessionId = 'old-saved-session';
    fs.writeFileSync(file, JSON.stringify(saved));
    const reloaded = new AccountSessionContextStore({ contextFilePath: path.join(dir, 'account-session-contexts.json') });
    assert.equal(reloaded.liveState('Alice').sessionId, null);
    assert.equal(reloaded.liveState('Alice').cookieHeader, '__dcfduid=d1');
  });

  test('a session moves with its device when the account is renamed', () => {
    const { store } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'd1' }, sessionId: 'gateway-1' });
    store.migrate('Alice', 'Carol');
    assert.equal(store.liveState('Carol').sessionId, 'gateway-1');
    assert.equal(store.liveState('Alice').sessionId, null);
  });

  test('an answer that repeats the same cookies changes nothing and writes nothing', async () => {
    const { store, file } = freshStore();
    assert.deepEqual(store.applyCookies('Alice', { __dcfduid: 'd1' }), ['__dcfduid']);
    await store.flush();
    const revision = store.liveState('Alice').revision;
    let saves = 0;
    const original = store._save.bind(store);
    store._save = () => { saves += 1; original(); };

    for (let i = 0; i < 1000; i += 1) assert.deepEqual(store.applyCookies('Alice', { __dcfduid: 'd1' }), []);
    assert.equal(saves, 0);
    assert.equal(store.liveState('Alice').revision, revision);
    assert.equal(store.stats.cookieUpdates, 1);
    assert.ok(fs.existsSync(file));
  });

  test('reads of an account that changed nothing do not write the file', () => {
    const { store } = freshStore();
    store.updateContext('Alice', { cookies: { __dcfduid: 'd1' } });
    let saves = 0;
    const original = store._save.bind(store);
    store._save = () => { saves += 1; original(); };
    for (let i = 0; i < 100; i += 1) store.getOrCreateContext('Alice');
    assert.equal(saves, 0);
  });

  test('cookies are captured from any answer that sets them, and other cookies are ignored', () => {
    const suite = createHumanBehaviorSuite({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'capture-')) });
    const changed = suite.profiles.captureResponseCookies('Alice', answer('__dcfduid=abc; Path=/', 'theme=dark; Path=/', '__sdcfduid=xyz; Path=/'));
    assert.deepEqual(changed.sort(), ['__dcfduid', '__sdcfduid']);
    assert.equal(suite.profiles.liveAccountState('Alice').cookieHeader, '__dcfduid=abc; __sdcfduid=xyz');
    assert.deepEqual(suite.profiles.captureResponseCookies('Alice', answer('__dcfduid=abc; Path=/')), []);
    assert.deepEqual(suite.profiles.captureResponseCookies('Alice', answer('__dcfduid=new; Path=/')), ['__dcfduid']);
    assert.equal(suite.profiles.liveAccountState('Alice').cookieHeader, '__dcfduid=new; __sdcfduid=xyz');
  });

  test('a cookie value that is too long is not stored', () => {
    const suite = createHumanBehaviorSuite({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'capture-')) });
    const huge = 'x'.repeat(600);
    assert.deepEqual(suite.profiles.captureResponseCookies('Alice', answer(`__dcfduid=${huge}; Path=/`)), []);
    assert.equal(suite.profiles.liveAccountState('Alice').cookieHeader, '');
  });

  test('a hundred accounts under interleaved updates keep their own cookies', async () => {
    const { store, file } = freshStore();
    const names = Array.from({ length: 100 }, (_, i) => `account-${i}`);
    const expected = new Map();
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let round = 0; round < 20; round += 1) {
      for (let i = 0; i < 500; i += 1) {
        const name = names[Math.floor(random() * names.length)];
        const value = `v${round}-${Math.floor(random() * 3)}`;
        store.applyCookies(name, { __dcfduid: value });
        expected.set(name, value);
      }
    }
    // Each account reads only its own value, straight from memory.
    for (const name of names) {
      if (expected.has(name)) assert.equal(store.liveState(name).cookieHeader, `__dcfduid=${expected.get(name)}`);
    }
    // And the file, once written, holds the same values for each account.
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).contexts;
    assert.equal(Object.keys(saved).length, names.length);
    for (const name of names) {
      const key = Object.keys(saved).find((k) => saved[k].accountLabel === name);
      assert.equal(saved[key].cookies.__dcfduid, expected.get(name));
    }
  });
});
