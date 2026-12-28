'use strict';
// The real server and its API on top of the simulated Discord, with a data folder
// of its own. Load this before the server: it reads its settings only once.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { FakeDiscord, Client } = require('./fake-discord');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-studio-test-'));
process.on('exit', () => fs.rmSync(DATA_DIR, { recursive: true, force: true }));
Object.assign(process.env, {
  DATA_DIR, VOICE_STUDIO_DISABLE_AUTH: 'true', API_WRITE_LIMIT_PER_MINUTE: '100000', API_READ_LIMIT_PER_MINUTE: '100000',
  DISCORD_REQUEST_GAP_MS: '0', VOICE_WATCHDOG_COOLDOWN_MS: '0',
});

const places = {
  HUB: '700000000000000001', // has a server tag
  LOUNGE: '700000000000000011',
  GAMING: '700000000000000012',
  MUSIC: '700000000000000013',
  DUO: '700000000000000014', // one person at most
  STAFF: '700000000000000015', // "guest" may not enter
  CHAT: '700000000000000016',
  CHAT_2: '700000000000000017',
  FRIENDS: '700000000000000002', // has no server tag
  MAJLIS: '700000000000000021',
  DIWAN: '700000000000000022',
  FRIENDS_CHAT: '700000000000000026',
  OWLS: '700000000000000003', // has a server tag
  NIGHT: '700000000000000031',
};
const discord = new FakeDiscord();
discord.addGuild({ id: places.HUB, name: 'Falcon Hub', features: ['GUILD_TAGS'], tag: 'FLCN', badge: 'a1b2c3', channels: [
  { id: places.LOUNGE, name: 'Lounge' }, { id: places.GAMING, name: 'Gaming' }, { id: places.MUSIC, name: 'Music' }, { id: places.DUO, name: 'Duo', user_limit: 1 },
  { id: places.STAFF, name: 'Staff', denied: ['guest'] }, { id: places.CHAT, name: 'chat', type: 0 }, { id: places.CHAT_2, name: 'chat-2', type: 0 },
] });
discord.addGuild({ id: places.FRIENDS, name: 'Friends', channels: [{ id: places.MAJLIS, name: 'Majlis' }, { id: places.DIWAN, name: 'Diwan' }, { id: places.FRIENDS_CHAT, name: 'chat', type: 0 }] });
discord.addGuild({ id: places.OWLS, name: 'Night Owls', features: ['GUILD_TAGS'], tag: 'OWL', badge: 'ffee00', channels: [{ id: places.NIGHT, name: 'Night' }] });
discord.addUser('guest', { guilds: [places.HUB] });
discord.install();

// Logins wait for each other for seconds; the tests only skip that waiting.
const { StaggeredLoginQueue, HumanBehaviorSimulator } = require('../../humanBehaviorModule');
StaggeredLoginQueue.prototype.enqueue = async (login) => login();
HumanBehaviorSimulator.prototype.pauseAfterReady = async () => {};

const server = require('../../server');
const { clients, rotations, stateCycles } = server;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`Timed out waiting for: ${what}`);
    await sleep(10);
  }
}

let httpServer;
let base;
const url = (pathname) => base + pathname;
async function call(method, pathname, body) {
  const response = await fetch(url(pathname), { method, headers: { 'content-type': 'application/json', 'x-voice-studio': '1' }, body: body && JSON.stringify(body) });
  return { status: response.status, ...await response.json() };
}
const get = (pathname) => call('GET', pathname);
const post = (pathname, body = {}) => call('POST', pathname, body);

/** Adds connected accounts without the login queue of the dashboard. */
function connect(...names) {
  for (const name of names) {
    const user = discord.users.get(name) || discord.addUser(name, { guilds: [places.HUB, places.FRIENDS, places.OWLS] });
    const client = new Client({ checkUpdate: false });
    client.token = user.token;
    discord.identify(client, user);
    clients.set(name, { client, token: user.token, connectedAt: Date.now() });
  }
}
/** The room and flags of the account, as Discord knows them. */
function atDiscord(name) {
  const state = discord.voice.get(discord.users.get(name).id);
  return state ? { room: state.channel_id, mute: state.self_mute, deaf: state.self_deaf } : null;
}
const join = async (accounts, guildId, channelId, flags) => (await post('/api/voice/join', { accounts, guildId, channelId, ...flags })).results;
async function setState(accounts, flags) {
  const { operationId } = await post('/api/voice/state', { accounts, ...flags });
  const operation = await until(async () => { const state = await get(`/api/voice/state/operations/${operationId}`); return !state.pending && state; }, 'the state change');
  return operation.result.results;
}
/** Runs the next step of an automation task without waiting for its interval. */
async function nextStep(task) {
  task.nextAt = 1;
  for (const name of task.accounts) if (task.accountNextAt) task.accountNextAt[name] = 1;
  await task.runTick();
}
const events = [];
const eventsOf = (type) => events.filter((event) => event.type === type);

async function start() {
  server.liveEvents.on('event', (event) => events.push(event));
  httpServer = http.createServer(server.app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${httpServer.address().port}`;
}
async function stop() {
  server.stopAllPlayingSessions('test');
  for (const task of rotations.values()) await post('/api/voice/rotation/stop', { id: task.id });
  for (const task of stateCycles.values()) await post('/api/voice/state-cycle/stop', { id: task.id });
  await post('/api/profile/rotation/stop');
  for (const { client } of clients.values()) client.destroy();
  httpServer.closeAllConnections();
  httpServer.close();
}

module.exports = {
  DATA_DIR, FakeDiscord, discord, places, server, start, stop, url, get, post,
  connect, atDiscord, join, setState, nextStep, sleep, until, eventsOf,
};
