// Loads the data and keeps it current with the server's live events.
import { logActivity } from './activity-log.js';
import { api, emit, findClient, refresh, store, titleOf } from './core.js';
import { serverText, t } from './i18n.js';
import { toast } from './ui.js';

// One request at a time per kind; a change during a request loads once more.
function loader(load) {
  let running = null;
  let again = false;
  return function run() {
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        do { again = false; await load(); } while (again);
        refresh();
      } finally { running = null; }
    })();
    return running;
  };
}
const RETRY_LOAD_MS = 5000;
// Many events, one reload: the first event starts the wait, the others join it.
function soon(load, delayMs) {
  let timer = null;
  const start = (waitMs) => {
    timer ||= setTimeout(() => {
      timer = null;
      load().catch((error) => {
        console.warn('[live] reload failed', error);
        // Without this the page kept the old state until the next event. After an
        // interruption everything is loaded again anyway.
        if (store.live !== 'offline') start(RETRY_LOAD_MS);
      });
    }, waitMs);
  };
  return () => start(delayMs);
}

function applySnapshot({ clients, sessions }) {
  store.clients = clients || [];
  store.sessions = sessions || [];
  store.loaded = true;
}
export const loadLogin = loader(async () => { store.login = await api('/api/auth/status'); });
export const loadSnapshot = loader(async () => applySnapshot(await api('/api/dashboard/snapshot')));
export const loadTasks = loader(async () => {
  const [rotations, cycles] = await Promise.all([api('/api/voice/rotations'), api('/api/voice/state-cycles')]);
  store.rotations = rotations.rotations || [];
  store.cycles = cycles.cycles || [];
});
// The list of rooms is long, so after a change only that server is loaded again.
const changedGuilds = new Set(); // '*' stands for all of them
let countsMeanwhile = null; // while the list is loading: these may be newer than it
function applyCounts({ guilds }) {
  for (const { guildId, voiceChannels } of store.catalog) {
    const counts = guilds[guildId];
    if (counts) for (const room of voiceChannels) room.members = counts[room.id] ?? room.members;
  }
}
const loadRooms = loader(async () => {
  const guildIds = [...changedGuilds];
  if (!guildIds.length) return;
  changedGuilds.clear();
  countsMeanwhile = [];
  const all = guildIds.includes('*');
  try {
    const { guilds = [] } = await api(all ? '/api/voice/guilds' : `/api/voice/guilds?guildIds=${guildIds.join()}`);
    store.catalog = all ? guilds : [...store.catalog.filter(({ guildId }) => !guildIds.includes(guildId)), ...guilds];
    countsMeanwhile.forEach(applyCounts);
  } catch (error) {
    guildIds.forEach((id) => changedGuilds.add(id));
    throw error;
  } finally { countsMeanwhile = null; }
});
export const loadCatalog = () => { changedGuilds.add('*'); return loadRooms(); };
export const loadPlaying = loader(async () => {
  store.playing = (await api('/api/playing/sessions')).sessions || [];
  store.playingLoaded = true;
});
export const loadCommands = loader(async () => {
  const { settings, timedRoom, recent, trial } = await api('/api/discord/commands');
  store.commands = { settings, timedRoom, recent, trial };
});
export const loadProfile = loader(async () => {
  const { nitro, texts } = await api('/api/profile/status');
  store.texts = texts;
  for (const [name, details] of Object.entries(nitro || {})) store.nitro.set(name.toLocaleLowerCase(), details);
});
export const loadJoins = loader(async () => {
  const { run, processes } = await api('/api/ts/joins');
  store.joinRun = run;
  store.joins = new Map(processes.map((join) => [join.account, join]));
});
export const loadMediaLog = loader(async () => { store.mediaLog = (await api('/api/voice/media-outcomes')).outcomes || []; });

const snapshotSoon = soon(loadSnapshot, 250);
const tasksSoon = soon(loadTasks, 400);
const roomsSoon = soon(loadRooms, 1500);
const catalogSoon = (guildId = '*') => { changedGuilds.add(guildId); roomsSoon(); };
const playingSoon = soon(loadPlaying, 400);
const commandsSoon = soon(loadCommands, 100);
const joinsSoon = soon(loadJoins, 100);
const mediaLogSoon = soon(loadMediaLog, 1000);
const profileSoon = soon(loadProfile, 400);

export async function loadAll() {
  const results = await Promise.allSettled([loadLogin(), loadSnapshot(), loadTasks(), loadCatalog(), loadPlaying(), loadCommands(), loadProfile(), loadJoins(), store.mediaLog && loadMediaLog()]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}
// After a gap in the live events anything may have changed.
export const everythingSoon = soon(() => { emit('catalog'); return loadAll(); }, 0);

// --- Live events -----------------------------------------------------------
function noteRepair({ type, account, result }) {
  const what = { rotation: 'repair.room', media: 'repair.media', playing: 'repair.playing' }[type] || 'repair.room';
  const failed = result?.ok === false;
  logActivity({ title: t(failed ? 'repair.failed' : 'repair.title'), detail: failed ? serverText(result.error) : t(what), tone: failed ? 'error' : 'info', account });
}
const handlers = {
  snapshot: (event) => { applySnapshot(event); refresh(); },
  'resync.required': everythingSoon,
  'account.connected': () => { snapshotSoon(); catalogSoon(); commandsSoon(); },
  'account.renamed': () => { snapshotSoon(); catalogSoon(); tasksSoon(); playingSoon(); joinsSoon(); },
  'account.health.changed': snapshotSoon,
  'account.offline': (event) => {
    snapshotSoon();
    logActivity({ title: t('event.accountLost'), detail: serverText(event.error), tone: 'warn', account: event.name });
  },
  'account.disconnected': ({ name }) => {
    store.clients = store.clients.filter((client) => client.name !== name);
    refresh();
    snapshotSoon(); catalogSoon(); tasksSoon(); playingSoon(); joinsSoon();
    logActivity({ title: t('event.accountRemoved'), tone: 'warn', account: name });
  },
  'session.updated': snapshotSoon,
  'session.removed': snapshotSoon,
  'session.restore.failed': (event) => {
    const error = serverText(event.error);
    logActivity({ title: t('event.restoreFailed'), detail: error, tone: 'error', account: event.name });
    toast(t('event.restoreFailedToast', { account: titleOf(event.name), error }), 'error');
  },
  'catalog.changed': ({ guildId }) => { catalogSoon(guildId || '*'); emit('catalog'); },
  'catalog.counts': (event) => { applyCounts(event); countsMeanwhile?.push(event); refresh(); },
  'operation.account.updated': (event) => emit('state-progress', event),
  // A manual action also marks the tasks of the account until their next step.
  'operation.completed': (event) => { if (event.operationId) emit('state-completed', event); snapshotSoon(); tasksSoon(); },
  'command.started': commandsSoon,
  'command.finished': (event) => { commandsSoon(); snapshotSoon(); emit('command', event.record); },
  'command.trial': commandsSoon,
  'timed-room.updated': commandsSoon,
  'media.outcome': () => { if (store.mediaLog) mediaLogSoon(); },
  'watchdog.repair': noteRepair,
  'join.process': (event) => { store.joins.set(event.account, event); refresh(); },
  'join.post_steps': (event) => {
    const join = store.joins.get(event.account);
    if (join) { store.joins.set(event.account, { ...join, postJoin: event.postJoin }); refresh(); }
  },
  'join.run': ({ run }) => {
    // The accounts of a new run come first in the list.
    if (run.id !== store.joinRun?.id) joinsSoon();
    store.joinRun = run;
    if (!run.active) emit('join-finished', run);
    refresh();
  },
  'profile.tag.progress': (event) => emit('tag-progress', event),
  'profile.text.run': ({ run, results }) => {
    const { texts } = store;
    const before = texts.run;
    if (results) texts.results = results; else if (run.id !== before?.id) texts.results = [];
    texts.run = run;
    if (before?.active && before.id === run.id && !run.active) emit('texts-finished', run);
    refresh();
  },
  'profile.text.progress': (event) => {
    const { results } = store.texts;
    const at = results.findIndex(({ account, field }) => account === event.account && field === event.field);
    if (at < 0) results.push(event); else results[at] = event;
    if (event.status === 'done') snapshotSoon();
    refresh();
  },
  'profile.text.list': (event) => { store.texts.lists[event.field] = event.list; refresh(); },
  'profile.rotations': ({ rotations, changed }) => {
    store.texts.rotations = rotations;
    const texts = changed && findClient(changed.account)?.texts;
    if (changed?.guildId) snapshotSoon();
    else if (texts) texts[changed.field] = changed.text;
    refresh();
  },
};
function handle(event) {
  if (handlers[event.type]) handlers[event.type](event);
  else if (event.type?.startsWith('task.')) tasksSoon();
  else if (event.type?.startsWith('playing.')) { playingSoon(); emit('playing-event'); }
}

const SILENT_MS = 70_000; // the server sends something at least every 25 seconds
let source = null;
let retryMs = 2000;
function setLive(state) {
  if (store.live === state) return;
  store.live = state;
  refresh();
}
export function connectLive() {
  if (source) return;
  const stream = new EventSource('/api/events');
  source = stream;
  let heardAt = Date.now();
  stream.onopen = () => {
    const wasInterrupted = store.live === 'offline';
    heardAt = Date.now();
    retryMs = 2000;
    setLive('live');
    if (wasInterrupted) everythingSoon();
  };
  stream.onmessage = (message) => {
    heardAt = Date.now();
    try { handle(JSON.parse(message.data)); } catch (error) { console.warn('[live] event failed', error); }
  };
  // A connection that died while the device slept reports no error; it only stays silent.
  const watch = setInterval(() => { if (Date.now() - heardAt > SILENT_MS) stream.onerror(); }, 10_000);
  stream.onerror = () => {
    clearInterval(watch);
    stream.close();
    if (source !== stream) return;
    source = null;
    setLive('offline');
    const delay = retryMs;
    retryMs = Math.min(30_000, retryMs * 2);
    // This request also asks for the password again when the login has expired.
    setTimeout(() => { loadSnapshot().catch(() => {}).finally(connectLive); }, delay);
  };
}

export function keepFresh() {
  const reload = () => { if (!document.hidden) for (const loadSoon of [snapshotSoon, tasksSoon, playingSoon, commandsSoon, joinsSoon, profileSoon]) loadSoon(); };
  setInterval(reload, 120_000);
  document.addEventListener('visibilitychange', reload);
}
