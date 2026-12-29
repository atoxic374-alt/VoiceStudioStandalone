// Shared state, the change bus and server calls. Nothing here touches the page.
import { alphabetical, t } from './i18n.js';

export const store = {
  clients: [], // every saved account; `id` is null while it is not connected
  sessions: [], // confirmed voice sessions, with the number of room members
  catalog: [], // voice rooms, one entry per account and server
  rotations: [],
  cycles: [],
  playing: [],
  playingLoaded: false,
  commands: { settings: null, timedRoom: null, recent: [], trial: null }, // written in Discord
  nitro: new Map(), // lower-case account name → Nitro and tag details
  // The owner's own nicknames, bios and statuses, how long each may be, how often it may change by itself, and what does.
  texts: { limits: {}, lists: {}, shortest: {}, rotations: [], run: null, results: [] },
  mediaLog: null, // what became of every Video and Stream; loaded with the Voice section
  joins: new Map(), // account → how joining a server went, or is going
  joinRun: null, // the accounts that join one after another
  login: {}, // who uses this page: `role` is owner or client
  live: 'connecting', // connecting | live | offline
  loaded: false,
};

const listeners = new Map();
export function on(type, handler) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(handler);
  return () => listeners.get(type).delete(handler);
}
export function emit(type, detail) {
  for (const handler of listeners.get(type) || []) {
    try { handler(detail); } catch (error) { console.error(`[ui] ${type}`, error); }
  }
}

// Many events can arrive together; the page is drawn once for all of them.
let renderQueued = false;
export function refresh() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; emit('render'); });
}

export class ApiError extends Error {
  constructor(message, { status = 0, payload = null } = {}) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

let loginHandler = null;
export function setLoginHandler(handler) { loginHandler = handler; }

// The server answers some failures with HTTP 200 and `success: false`.
export async function api(path, { method = 'GET', body } = {}) {
  const options = { method, credentials: 'same-origin', cache: 'no-store', headers: {} };
  if (method !== 'GET') {
    options.headers = { 'Content-Type': 'application/json', 'X-Voice-Studio': '1' };
    options.body = JSON.stringify(body || {});
  }
  for (;;) {
    let response;
    // A read that hangs would hold up every later one of its kind.
    if (method === 'GET') options.signal = AbortSignal.timeout?.(60_000);
    try { response = await fetch(path, options); } catch { throw new ApiError(t('error.network')); }
    const payload = await response.json().catch(() => null);
    if (response.status === 401 && loginHandler) {
      await loginHandler();
      continue;
    }
    if (!response.ok || !payload || payload.success === false) {
      throw new ApiError(payload?.error || t('error.http', { status: response.status }), { status: response.status, payload });
    }
    return payload;
  }
}
export const post = (path, body) => api(path, { method: 'POST', body });

export function readStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch { return fallback; }
}
export function writeStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// --- Reading the state -----------------------------------------------------
export const findClient = (name) => store.clients.find((client) => client.name === name);
export const accountTitle = (client) => client?.nickname || client?.displayName || client?.username || client?.name || '';
export const titleOf = (name) => accountTitle(findClient(name)) || name;
/** The nickname, bio or status that an account shows in a server, or without one in all of Discord. Undefined: not known. */
export function profileText(name, field, guildId = '') {
  const client = findClient(name);
  if (!guildId) return client?.texts?.[field];
  const none = field === 'nickname' && client?.serverTexts ? '' : undefined; // Discord does not tell a server's bio.
  return client?.serverTexts?.[guildId]?.[field] ?? none;
}
export const isOnline = (client) => !!client?.id;
export const onlineClients = () => store.clients.filter(isOnline);

// ready | room | off | reconnecting | offline | verification
export function accountStatus(client) {
  // The server keeps trying after an outage, but Discord asks the person to verify.
  if (!isOnline(client)) return { 'verification-required': 'verification', 'connection-failed': 'reconnecting', 'rate-limited': 'reconnecting' }[client?.health?.credentialState] || 'offline';
  if (client.health?.state === 'degraded') return 'reconnecting';
  if (client.voice) return 'room';
  return client.off ? 'off' : 'ready'; // `off` was written in Discord
}

export const VOICE_MODES = {
  unmute: { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false },
  mute: { selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false },
  deaf: { selfMute: true, selfDeaf: true, selfVideo: false, selfStream: false },
  cam: { selfMute: false, selfDeaf: false, selfVideo: true, selfStream: false },
  stream: { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: true },
};
// An account has one mode at a time, in this order.
export function modeOf(voice) {
  if (!voice) return null;
  if (voice.selfStream) return 'stream';
  if (voice.selfVideo) return 'cam';
  if (voice.selfDeaf) return 'deaf';
  return voice.selfMute ? 'mute' : 'unmute';
}

export function guildList() {
  const guilds = new Map();
  for (const entry of store.catalog) {
    if (!guilds.has(entry.guildId)) guilds.set(entry.guildId, { id: entry.guildId, name: entry.guildName, icon: entry.guildIcon, accounts: new Map() });
    guilds.get(entry.guildId).accounts.set(entry.account, entry.voiceChannels || []);
  }
  return alphabetical(guilds.values());
}

// The rooms of one server, with the accounts that may enter each of them.
export function roomList(guildId, accounts = null) {
  const rooms = new Map();
  for (const entry of store.catalog) {
    if (entry.guildId !== guildId || (accounts && !accounts.includes(entry.account))) continue;
    for (const channel of entry.voiceChannels || []) {
      if (!rooms.has(channel.id)) rooms.set(channel.id, { ...channel, accounts: [] });
      const room = rooms.get(channel.id);
      room.members = Math.max(room.members, channel.members);
      room.accounts.push(entry.account);
    }
  }
  return alphabetical(rooms.values());
}

// Without a server, every server is searched.
export function roomName(guildId, channelId) {
  for (const entry of store.catalog) {
    if (guildId && entry.guildId !== guildId) continue;
    const room = entry.voiceChannels?.find((channel) => channel.id === channelId);
    if (room) return room.name;
  }
  return channelId || '';
}
