const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Runs in its own process, so this never touches real saved accounts.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-connect-'));
process.env.DATA_DIR = dataDir;
process.env.VOICE_STUDIO_DISABLE_AUTH = 'true';
const { Client } = require('@lng2004/discord.js-selfbot-v13');
const { app, clients } = require('../server');

const realFetch = globalThis.fetch;
const realLogin = Client.prototype.login;
const realDestroy = Client.prototype.destroy;
let server;
let base;
let preflightStatus = 200;
const preflightHeaders = [];

const post = async (url, body) => {
  const response = await realFetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Voice-Studio': '1' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};

test.before(async () => {
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://discord.com/api/v10/users/@me', 'no other network call is expected');
    preflightHeaders.push(options.headers);
    return new Response('{}', { status: preflightStatus });
  };
  Client.prototype.login = async function login(token) {
    this.user = { id: `id-${token}`, username: `user-${token}` };
    return token;
  };
  Client.prototype.destroy = async () => {};
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  globalThis.fetch = realFetch;
  Client.prototype.login = realLogin;
  Client.prototype.destroy = realDestroy;
  clients.clear();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('an account connects end to end, with and without a requested name', async () => {
  const named = await post('/api/discord/connect', { token: 'fake-a', name: 'Alpha' });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.ok(clients.has('Alpha'));

  const unnamed = await post('/api/discord/connect', { token: 'fake-b' });
  assert.equal(unnamed.status, 200, JSON.stringify(unnamed.body));
  assert.ok(clients.has('user-fake-b'), 'the Discord name replaces the temporary one');

  assert.deepEqual(preflightHeaders.map((headers) => headers.Authorization), ['fake-a', 'fake-b']);
  // The library sets one default User-Agent; accounts must not get their own identity.
  assert.equal(preflightHeaders[0]['User-Agent'], preflightHeaders[1]['User-Agent']);
});

test('a rejected account can be retried instead of staying "in progress"', async () => {
  preflightStatus = 401;
  assert.equal((await post('/api/discord/connect', { token: 'fake-c', name: 'Gamma' })).status, 400);
  assert.equal(clients.has('Gamma'), false);
  preflightStatus = 200;
  const retry = await post('/api/discord/connect', { token: 'fake-c', name: 'Gamma' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
});

test('membership checks run in parallel, stay bounded, and keep the requested order', async () => {
  const guild = { id: '42', name: 'Guild' };
  const names = Array.from({ length: 9 }, (_, index) => `member-${index}`);
  let active = 0;
  let peak = 0;
  names.forEach((name, index) => clients.set(name, { client: {
    fetchInvite: async () => ({ guild }),
    guilds: { cache: new Map(), fetch: async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20 * (names.length - index)));
      active -= 1;
      if (index === 3) throw new Error('boom');
      return new Map(index % 2 ? [] : [[guild.id, guild]]);
    } },
  } }));
  try {
    const { status, body } = await post('/api/ts/check-membership', { inviteUrl: 'https://discord.gg/abc123', accounts: names });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.results.map((item) => item.name), names);
    assert.deepEqual(body.summary, { total: 9, members: 5, notMembers: 3, failed: 1 });
    assert.equal(peak, 6);
  } finally {
    for (const name of names) clients.delete(name);
  }
});
