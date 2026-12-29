const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const FFMPEG_PATH = require('ffmpeg-static');
const { EventEmitter } = require('events');
const { monitorEventLoopDelay } = require('perf_hooks');
const { Client, Constants, SnowflakeUtil, Util, Options } = require('@lng2004/discord.js-selfbot-v13');
const helmet = require('helmet');

const AUTH_COOKIE = 'voice_studio_auth';
const CLIENT_DEVICE_COOKIE = 'voice_studio_client_device';
const AUTH_TTL_MS = 12 * 60 * 60 * 1000;
// The auth session intentionally expires after 12 hours, but the device
// binding must survive that expiry so the same client can log in again.
const CLIENT_DEVICE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
// Fail closed: a production deployment without an owner password must not expose the API.
// A deliberate development-only switch may skip the login prompt on a local preview.
// Production always requires authentication, even if the bypass variable is accidentally set.
const AUTH_ENABLED = process.env.NODE_ENV === 'production' || process.env.VOICE_STUDIO_DISABLE_AUTH !== 'true';
const app = express();
const PORT = Number(process.env.PORT || 5050);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
// Restore the October 21 media path: prefer the authenticated VoiceManager
// connection for camera and Go Live. Streamer remains a guarded fallback only
// after the primary owner is no longer active.
// 'primary' = media goes over the login library's own voice connection. That
// needs DAVE (Discord's end-to-end encryption): since March 2026 Discord closes
// every voice socket without it (code 4017) outside Stage rooms. Until the login
// library ships DAVE, the streaming library carries all media instead. Exactly
// one of the two is used for a start; they never run side by side.
const MEDIA_TRANSPORT_MODE = 'primary';
function loginLibrarySupportsDave(manifest) {
  const { dependencies, optionalDependencies, peerDependencies } = manifest || {};
  return Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies }).some((name) => /davey|libdave/i.test(name));
}
const PRIMARY_MEDIA_TRANSPORT_USABLE = MEDIA_TRANSPORT_MODE === 'primary' && (() => {
  try { return loginLibrarySupportsDave(require('@lng2004/discord.js-selfbot-v13/package.json')); }
  catch { return false; }
})();
function isEmptyPersistedJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim());
    if (Array.isArray(value)) return value.length === 0;
    if (!value || typeof value !== 'object') return true;
    if ('rotations' in value || 'stateCycles' in value || 'pendingVoiceLeaves' in value) return !(value.rotations?.length || value.stateCycles?.length || value.pendingVoiceLeaves?.length);
    return Object.keys(value).length === 0;
  } catch {
    return false;
  }
}
/** The file and the copies an upload may leave next to it, "accounts (1).enc", newest first. */
function listDataFiles(fileName, dataDir = DATA_DIR) {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`^${escapeRegExp(fileName)}(?:\\s*\\(\\d+\\))?(?:\\.txt|\\.json\\.txt)?$`, 'i'),
    ...(ext ? [new RegExp(`^${escapeRegExp(stem)}\\s*\\(\\d+\\)${escapeRegExp(ext)}(?:\\.txt)?$`, 'i')] : []),
  ];
  try {
    return fs.readdirSync(dataDir).flatMap((name) => {
      if (!patterns.some((pattern) => pattern.test(name))) return [];
      const fullPath = path.join(dataDir, name);
      const stat = fs.statSync(fullPath);
      return stat.isFile() ? [{ fullPath, name, mtimeMs: stat.mtimeMs }] : [];
    }).sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  } catch (error) {
    console.warn(`[storage] unable to scan data directory for ${fileName}:`, error.message);
    return [];
  }
}
function resolveDataFile(fileName) {
  const existing = listDataFiles(fileName);
  if (existing.length) {
    const canonical = existing.find((file) => file.name === fileName)?.fullPath || existing[0].fullPath;
    // A restart can create an empty canonical JSON file before an uploaded
    // compatibility export is restored. Prefer the non-empty export in that
    // case so saved voice sessions, tasks, and Playing sessions are retained.
    if (fileName.endsWith('.json') && isEmptyPersistedJson(canonical)) {
      const backup = existing.find((file) => file.fullPath !== canonical && !isEmptyPersistedJson(file.fullPath))?.fullPath;
      if (backup) return backup;
    }
    return canonical;
  }
  return path.join(DATA_DIR, fileName);
}
const ACCOUNT_FILE = path.join(DATA_DIR, 'accounts.enc');
const ACCOUNT_JSON_FILE = path.join(DATA_DIR, 'accounts.json');
const ACTIVE_TOKENS_FILE = path.join(DATA_DIR, 'active-tokens.json');
const FAILED_TOKENS_FILE = path.join(DATA_DIR, 'failed-tokens.json');
const VOICE_STATE_FILE = path.join(DATA_DIR, 'voice-sessions.json');
const AUTOMATION_TASKS_FILE = path.join(DATA_DIR, 'automation-tasks.json');
const PLAYING_FILE = path.join(DATA_DIR, 'playing-sessions.json');
const PROFILE_TEXTS_FILE = path.join(DATA_DIR, 'profile-texts.json');
const PLAYING_LOG_FILE = path.join(DATA_DIR, 'playing-events.log');
const REFUSED_ACCOUNTS_FILE = path.join(DATA_DIR, 'refused-accounts.log');
const CLIENT_BIND_FILE = path.join(DATA_DIR, 'client-binding.json');
const MEDIA_LOG_FILE = path.join(DATA_DIR, 'media-events.log');
const MEDIA_RETRY_STATE_FILE = path.join(DATA_DIR, 'media-retry-state.json');
const PORTABLE_BACKUP_FILE = path.join(DATA_DIR, 'voice-studio-portable-backup.json');
const PORTABLE_BACKUP_MARKER = path.join(DATA_DIR, '.voice-studio-portable-backup-applied');
fs.mkdirSync(DATA_DIR, { recursive: true });
const { createHumanBehaviorSuite, isReservedAccountName, loadCatalogOverride, PROFILE_CATALOG, refreshWebBuildNumber } = require('./humanBehaviorModule');
const { loadStreamingLibrary, transportProblem, openGoLive, PictureSender } = require('./mediaTransport');
const humanSuite = createHumanBehaviorSuite({
  dataDir: DATA_DIR,
  filePath: path.join(DATA_DIR, 'discord-client-profiles.json'),
  contextFilePath: path.join(DATA_DIR, 'account-session-contexts.json'),
  // Optional: a newer device catalog without a code change (see README, "الأجهزة المحاكاة وحدودها").
  ...loadCatalogOverride(path.join(DATA_DIR, 'device-catalog.json')),
  loginQueueOptions: {
    minGapMs: 1400,
    maxGapMs: 3800,
  },
});
const humanSimulator = humanSuite?.simulator || null;

const humanContextStore = humanSuite?.contextStore || humanSuite?.profileStore?._ensureContextStore?.() || null;

function sanitizeContextSummaryForAccount(accountKey, hints = {}) {
  try {
    if (humanSuite?.profileStore && typeof humanSuite.profileStore.getAccountContextSummary === 'function') {
      return humanSuite.profileStore.getAccountContextSummary(accountKey, hints);
    }
    if (humanContextStore && typeof humanContextStore.getSummary === 'function') {
      const profile = humanSuite?.profileStore?.getOrCreateProfile?.(accountKey, hints) || null;
      return humanContextStore.getSummary(accountKey, profile);
    }
  } catch {}
  return null;
}

function applyContextPayloadToAccount(accountKey, payload = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const store = humanSuite?.profileStore;
  if (!store) return null;
  let updated = null;
  if (payload.contextProperties && typeof payload.contextProperties === 'object' && typeof store.updateAccountContextProperties === 'function') {
    updated = store.updateAccountContextProperties(accountKey, payload.contextProperties);
  }
  if (payload.proxyContext && typeof payload.proxyContext === 'object' && typeof store.updateAccountProxyContext === 'function') {
    updated = store.updateAccountProxyContext(accountKey, payload.proxyContext);
  }
  return updated ? sanitizeContextSummaryForAccount(accountKey) : null;
}


async function applyHumanStepPause(accountKey, kind, fallbackMs, isStillValid = () => true) {
  if (!isStillValid()) return false;
  const waitMs = humanSimulator && typeof humanSimulator.stepDelayMs === 'function'
    ? humanSimulator.stepDelayMs(accountKey, kind, fallbackMs)
    : Math.max(150, Number(fallbackMs) || 600);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return isStillValid();
}

// Every file of the page counts, also one that is added later.
function getBuildVersion() {
  const pageFiles = fs.readdirSync(path.join(__dirname, 'public'), { recursive: true }).sort().map((file) => path.join('public', file));
  return crypto.createHash('sha256').update(['server.js', 'package.json', ...pageFiles].map((file) => {
    const fullPath = path.join(__dirname, file);
    try { const stat = fs.statSync(fullPath); return `${file}:${stat.size}:${stat.mtimeMs}`; } catch { return `${file}:missing`; }
  }).join('|')).digest('hex').slice(0, 16);
}

// Event logs keep the current file and one older one, so they cannot fill the disk.
const MAX_EVENT_LOG_BYTES = 5 * 1024 * 1024;
function appendEventLog(file, record) {
  const line = `${JSON.stringify(record)}\n`;
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size || 0;
  if (size && size + Buffer.byteLength(line) > MAX_EVENT_LOG_BYTES) fs.renameSync(file, file.replace(/\.log$/, '.old.log'));
  fs.appendFileSync(file, line, { mode: 0o600 });
}
// The last records, oldest first. A line cut off by a crash is skipped.
function readEventLog(file, count, bytes = 1024 * 1024) {
  let handle;
  try { handle = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const { size } = fs.fstatSync(handle);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(handle, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8').split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).slice(-count);
  } finally { fs.closeSync(handle); }
}
function logMediaEvent(level, event, details = {}) {
  const record = { time: new Date().toISOString(), level, event, ...details };
  try { appendEventLog(MEDIA_LOG_FILE, record); } catch (error) { console.warn('[media-log] write failed:', error.message); }
  if (level === 'error') console.warn(`[media:${event}]`, details.error || details.stage || 'operation failed');
  if (noteMediaOutcome(record)) emitLive('media.outcome', { account: record.account });
}
// The log has a dozen lines for one camera or screen share. The page shows what
// became of it: did it work, if not why, and what does the server do next.
const MEDIA_OUTCOMES_KEPT = 300;
const mediaOutcomes = []; // oldest first; `times` counts the same outcome again and again
let mediaOutcomeSequence = 0;
/** Returns whether the outcomes changed. */
function noteMediaOutcome({ time, event, account, guildId, channelId, mediaKind, ...details }) {
  const last = () => mediaOutcomes.findLast((entry) => entry.account === account);
  const add = (outcome, more) => {
    const previous = last();
    const kind = mediaKind || previous?.mediaKind;
    if (!account || !kind) return false;
    const repeated = previous?.outcome === outcome && previous.mediaKind === kind && previous.error === more.error
      && (outcome === 'started' || previous.channelId === channelId);
    if (repeated) mediaOutcomes.splice(mediaOutcomes.indexOf(previous), 1);
    mediaOutcomes.push({ id: ++mediaOutcomeSequence, time, account, guildId, channelId, mediaKind: kind, outcome, times: repeated ? previous.times + 1 : 1, ...more });
    if (mediaOutcomes.length > MEDIA_OUTCOMES_KEPT) mediaOutcomes.shift();
    return true;
  };
  const problem = (outcome, error = details.error) => add(outcome, { error: redact(error || 'Media transport failed').slice(0, 300) });
  switch (event) {
    case 'media.ready': return add('started', { durationMs: details.durationMs });
    case 'media.queue_complete': return !details.ok && !details.cancelled && !details.notTried && problem('failed');
    // One that ends before it was live is a failed start, which is logged as well.
    case 'media.runtime_failed':
    case 'stream.runtime_failed': return details.live !== false && problem('interrupted');
    // Without an error it is from a version that also took one that waited for its turn for stopped.
    case 'watchdog.media_repair': return !!details.error && problem('interrupted', 'The regular check found that it had stopped');
    // What the server does next is logged right after the problem.
    case 'media.restart_scheduled':
    case 'media.restart_dropped':
    case 'media.automatic_recovery_paused': {
      const entry = last();
      if (event === 'media.restart_dropped' ? !entry?.nextTryMs : !entry?.error || !(Date.parse(time) - Date.parse(entry.time) < 5000)) return false;
      if (event === 'media.restart_scheduled') entry.nextTryMs ??= details.delayMs;
      else if (event === 'media.restart_dropped') delete entry.nextTryMs;
      else entry.paused = true;
      return true;
    }
    default: return false;
  }
}
for (const record of readEventLog(MEDIA_LOG_FILE, Infinity, MAX_EVENT_LOG_BYTES)) if (record?.event) noteMediaOutcome(record);
function safeErrorSummary(error) {
  const source = error && typeof error === 'object' ? error : { message: String(error ?? 'Unknown error') };
  const summary = {
    name: String(source.name || 'Error').slice(0, 80),
    message: redact(source.message || 'Unknown error').slice(0, 500),
  };
  for (const key of ['code', 'status', 'statusCode']) {
    const value = source[key];
    if (typeof value === 'string' || typeof value === 'number') summary[key] = String(value).slice(0, 80);
  }
  return summary;
}
function isRecoverableDiscordInteractionError(error) {
  const message = String(error?.message || error || '');
  return Number(error?.code) === 50035
    && (message.includes('Invalid Form Body') || message.includes('Component validation failed'));
}
// discord.js-selfbot-v13 can reject a stale/external button interaction after
// the message has changed. Do not let that rejection terminate Railway.
process.on('unhandledRejection', (error) => {
  if (isRecoverableDiscordInteractionError(error)) {
    console.warn('[discord] ignored stale or invalid component interaction:', safeErrorSummary(error));
    return;
  }
  // Do not dump request objects, headers, cookies, or dependency stacks to Railway logs.
  console.error('[process] unhandled rejection:', safeErrorSummary(error));
});

// Account tokens are persisted only as an authenticated AES-256-GCM payload.
// Set DATA_ENCRYPTION_KEY in production to keep this storage independent from
// the login password; APP_PASSWORD is retained as a backwards-compatible fallback.
function persistenceKey(secret = process.env.DATA_ENCRYPTION_KEY || process.env.APP_PASSWORD || 'voice-studio-local-storage') { return crypto.createHash('sha256').update(String(secret)).digest(); }
function persistenceKeyCandidates() {
  return [...new Set([
    process.env.DATA_ENCRYPTION_KEY,
    process.env.APP_PASSWORD,
    'voice-studio-local-storage',
  ].filter(Boolean).map(String))].map(persistenceKey);
}
// The device of each account and its session. Without them an account that is restored
// on another server (or after a restart onto a new disk) would get a new device.
const IDENTITY_DATA_NAMES = ['discord-client-profiles.json', 'account-session-contexts.json'];
const PORTABLE_DATA_NAMES = ['accounts.enc', 'voice-sessions.json', 'automation-tasks.json', 'playing-sessions.json', 'profile-texts.json', ...IDENTITY_DATA_NAMES];
function canonicalPortableName(name) {
  const safeName = path.basename(String(name || ''));
  return PORTABLE_DATA_NAMES.find((fileName) => {
    const ext = path.extname(fileName);
    const stem = ext ? fileName.slice(0, -ext.length) : fileName;
    const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${escapeRegExp(fileName)}(?:\\s*\\(\\d+\\))?(?:\\.txt|\\.json\\.txt)?$`, 'i').test(safeName)
      || Boolean(ext && new RegExp(`^${escapeRegExp(stem)}\\s*\\(\\d+\\)${escapeRegExp(ext)}(?:\\.txt)?$`, 'i').test(safeName)) ? fileName : false;
  });
}
function isPortableDataName(name) { return Boolean(canonicalPortableName(name)); }
function encryptedRecordsText(records, key = persistenceKey()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()]);
  return JSON.stringify({ version: 1, iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: encrypted.toString('base64url') });
}
function decryptAccountPayload(contents) {
  try {
    const payload = JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, '').trim());
    if (payload?.version !== 1 || !payload.iv || !payload.tag || !payload.data) return false;
    for (const key of persistenceKeyCandidates()) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(payload.tag, 'base64url'));
        const plain = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64url')), decipher.final()]);
        if (Array.isArray(JSON.parse(plain.toString('utf8')))) return true;
      } catch {}
    }
  } catch {}
  return false;
}
const sha256 = (contents) => crypto.createHash('sha256').update(contents).digest('hex');
// The devices of the accounts and their sessions as they are on disk now (the memory
// is written first, so the file is the same as what the accounts use).
function identityBackupContents() {
  humanSuite.flushIdentity();
  const contents = {};
  for (const name of IDENTITY_DATA_NAMES) {
    const file = path.join(DATA_DIR, name);
    if (fs.existsSync(file)) contents[name] = fs.readFileSync(file, 'utf8');
  }
  return contents;
}
// Everything that a move to another server needs, also of accounts that are not
// connected now. The page names what is not in it: the logs and the binding of the
// client's device.
function portableBackupPayload() {
  const accounts = allAccountRecords();
  if (!accounts.length) throw new Error('There are no saved accounts to back up yet');
  // The task file is complete at any time, also while the app is still starting.
  const tasks = loadAutomationTasks();
  delete tasks.pendingVoiceLeaves; // On the new server every account starts outside its room.
  const contents = {
    'accounts.enc': encryptedRecordsText(accounts),
    'voice-sessions.json': JSON.stringify(savedVoiceSessions(), null, 2),
    'automation-tasks.json': JSON.stringify({ version: 1, ...tasks, savedAt: Date.now() }, null, 2),
    'playing-sessions.json': JSON.stringify([...playingSessions.values()].map(({ timer, running, ...session }) => session), null, 2),
    // Only with something in it: an older version refuses a backup with a file that it does not know.
    ...(profileRotations.size || Object.values(profileTextLists).some((list) => list.length) ? { 'profile-texts.json': profileTextsFile() } : {}),
    ...identityBackupContents(),
  };
  const files = Object.entries(contents).map(([name, text]) => {
    const data = Buffer.from(text);
    return { name, data: data.toString('base64'), sha256: sha256(data) };
  });
  return { format: 'voice-studio-portable-backup', version: 1, createdAt: new Date().toISOString(), files };
}
function portableBackupSummary() {
  const accounts = allAccountRecords();
  const tasks = loadAutomationTasks();
  return {
    accounts: accounts.length,
    offline: accounts.filter(({ name }) => !clients.has(name)).length,
    tasks: tasks.rotations.length + tasks.stateCycles.length,
    playing: playingSessions.size,
    accountsUnreadable: accountStoreUnreadable,
    // The new server opens the accounts only with the same value.
    key: process.env.DATA_ENCRYPTION_KEY ? 'DATA_ENCRYPTION_KEY' : process.env.APP_PASSWORD ? 'APP_PASSWORD' : null,
  };
}
function nextImportedDataName(name, reserved = new Set()) {
  if (!fs.existsSync(path.join(DATA_DIR, name)) && !reserved.has(name)) return name;
  if (name.startsWith('accounts.enc')) {
    for (let index = 1; index < 10000; index += 1) {
      const candidate = `accounts.enc(${index}).txt`;
      if (!fs.existsSync(path.join(DATA_DIR, candidate)) && !reserved.has(candidate)) return candidate;
    }
  } else {
    const canonical = canonicalPortableName(name);
    const ext = path.extname(canonical || name);
    const stem = ext ? (canonical || name).slice(0, -ext.length) : (canonical || name);
    for (let index = 1; index < 10000; index += 1) {
      const candidate = `${stem} (${index})${ext}`;
      if (!fs.existsSync(path.join(DATA_DIR, candidate)) && !reserved.has(candidate)) return candidate;
    }
  }
  throw new Error('Unable to choose a unique imported data filename');
}
function findPortableBackupFile() {
  if (fs.existsSync(PORTABLE_BACKUP_FILE)) return PORTABLE_BACKUP_FILE;
  try {
    const candidates = fs.readdirSync(DATA_DIR).filter((name) => /^voice-studio-backup-.+\.json$/i.test(name)).flatMap((name) => {
      const fullPath = path.join(DATA_DIR, name);
      const stat = fs.statSync(fullPath);
      return stat.isFile() ? [{ fullPath, mtimeMs: stat.mtimeMs }] : [];
    }).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (candidates.length > 1) console.log(`[storage] found ${candidates.length} timestamped portable backups; using the newest file`);
    return candidates[0]?.fullPath || null;
  } catch (error) {
    console.warn('[storage] unable to scan for portable backup:', error.message);
    return null;
  }
}
function fileHash(file) {
  const hash = crypto.createHash('sha256');
  const handle = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let size = fs.readSync(handle, chunk); size > 0; size = fs.readSync(handle, chunk)) hash.update(chunk.subarray(0, size));
  } finally { fs.closeSync(handle); }
  return hash.digest('hex');
}
/** The first line of a file, however much follows it. */
function firstLine(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const parts = [];
    for (let size = fs.readSync(handle, chunk); size > 0; size = fs.readSync(handle, chunk)) {
      const end = chunk.subarray(0, size).indexOf(10);
      parts.push(Buffer.from(chunk.subarray(0, end < 0 ? size : end)));
      if (end >= 0) break;
    }
    return Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, '').trim();
  } finally { fs.closeSync(handle); }
}
function readPortableBackup(file) {
  // Older backups have profile images after the first line. These are left out, and
  // the file can be too large to read as a whole.
  const head = firstLine(file);
  if (head.endsWith('"images":[')) return JSON.parse(`${head}]}`);
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim());
}
function consumePortableBackup() {
  const importFile = findPortableBackupFile();
  if (!importFile) {
    console.log(`[storage] no portable backup found in ${DATA_DIR}; expected voice-studio-portable-backup.json or voice-studio-backup-*.json`);
    return;
  }
  try {
    const sourceHash = fileHash(importFile);
    try { if (fs.readFileSync(PORTABLE_BACKUP_MARKER, 'utf8').trim() === sourceHash) return; } catch {}
    const backup = readPortableBackup(importFile);
    if (backup?.format !== 'voice-studio-portable-backup' || backup.version !== 1 || !Array.isArray(backup.files) || !backup.files.length || backup.files.length > 100) {
      throw new Error('Unsupported or invalid portable backup format');
    }
    const decoded = backup.files.map((item) => {
      const name = String(item?.name || '');
      if (name !== path.basename(name) || name.includes('\\') || !isPortableDataName(name) || typeof item.data !== 'string' || item.data.length > 28_000_000) throw new Error('Backup contains an invalid file entry');
      const contents = Buffer.from(item.data, 'base64');
      if (contents.toString('base64') !== item.data || sha256(contents) !== item.sha256) throw new Error(`Backup integrity check failed for ${name}`);
      if (name.toLowerCase().startsWith('accounts.enc') && !decryptAccountPayload(contents)) throw new Error('The backup account file cannot be decrypted with this deployment DATA_ENCRYPTION_KEY/APP_PASSWORD');
      if (!name.toLowerCase().startsWith('accounts.enc')) JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, '').trim());
      return { name, contents };
    });
    // A backup made before the devices were kept leaves the devices here as they are.
    const carriesIdentity = decoded.some((item) => IDENTITY_DATA_NAMES.includes(item.name));
    const previousFiles = PORTABLE_DATA_NAMES
      .filter((fileName) => carriesIdentity || !IDENTITY_DATA_NAMES.includes(fileName))
      .flatMap((fileName) => listDataFiles(fileName));
    const recoveryDir = path.join(DATA_DIR, `.pre-portable-import-${Date.now()}`);
    const moved = [];
    const imported = [];
    try {
      if (previousFiles.length) {
        fs.mkdirSync(recoveryDir, { mode: 0o700 });
        for (const file of previousFiles) {
          const savedPath = path.join(recoveryDir, file.name);
          fs.renameSync(file.fullPath, savedPath);
          moved.push({ original: file.fullPath, saved: savedPath });
        }
      }
      const reserved = new Set();
      const staged = decoded.map((item) => ({ ...item, target: nextImportedDataName(item.name, reserved) }));
      for (const item of staged) reserved.add(item.target);
      for (const item of staged) {
        const target = path.join(DATA_DIR, item.target);
        const temp = `${target}.portable-tmp`;
        fs.writeFileSync(temp, item.contents, { mode: 0o600 });
        fs.renameSync(temp, target);
        imported.push(target);
      }
      fs.writeFileSync(`${PORTABLE_BACKUP_MARKER}.tmp`, sourceHash, { mode: 0o600 });
      fs.renameSync(`${PORTABLE_BACKUP_MARKER}.tmp`, PORTABLE_BACKUP_MARKER);
      if (carriesIdentity) humanSuite.reloadIdentity();
      console.log(`[storage] imported portable backup ${path.basename(importFile)} with ${staged.length} data files; ${moved.length} previous data files preserved in a recovery folder`);
    } catch (error) {
      for (const file of imported) fs.rmSync(file, { force: true });
      for (const file of moved.reverse()) {
        try { fs.renameSync(file.saved, file.original); } catch {}
      }
      throw error;
    }
  } catch (error) {
    console.warn(`[storage] portable backup ${path.basename(importFile)} was not imported:`, error.message);
  }
}
consumePortableBackup();
function saveEncryptedRecords(file, records) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', persistenceKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()]);
  const payload = JSON.stringify({ version: 1, iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: encrypted.toString('base64url') });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, payload, { mode: 0o600 });
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}
function saveAccountSnapshot(file, records) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}
function saveReadableAccountJson(records, file = ACCOUNT_JSON_FILE) {
  const cleanRecords = cleanAccountRecords(records);
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(cleanRecords, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(temp, 0o600); } catch {}
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}
function buildAccountSnapshot(records, defaultStatus = 'unknown') {
  const result = [];
  const seenNames = new Set();
  for (const item of Array.isArray(records) ? records : []) {
    const name = String(item?.name || '').trim().slice(0, 48);
    const nameKey = name.toLocaleLowerCase();
    if (!name || seenNames.has(nameKey)) continue;
    seenNames.add(nameKey);
    const snapshot = {
      name,
      status: String(item?.status || defaultStatus).slice(0, 24),
      savedAt: Number(item?.savedAt) || Date.now(),
    };
    const lastAttemptAt = Number(item?.lastAttemptAt);
    if (Number.isFinite(lastAttemptAt) && lastAttemptAt > 0) snapshot.lastAttemptAt = lastAttemptAt;
    if (item?.error) snapshot.error = redact(item.error).slice(0, 300);
    result.push(snapshot);
  }
  return result;
}
function saveAccounts(records, file = ACCOUNT_FILE) {
  saveEncryptedRecords(file, records);
}
function cleanAccountRecords(records) {
  const result = [];
  const seenTokens = new Set();
  const seenNames = new Set();
  for (const item of Array.isArray(records) ? records : []) {
    const token = normalizeDiscordTokenInput(item?.token);
    const name = String(item?.name || '').trim().slice(0, 48);
    if (!token || !name) continue;
    const tokenKey = connectionTokenKey(token);
    const nameKey = name.toLocaleLowerCase();
    if (seenTokens.has(tokenKey) || seenNames.has(nameKey)) continue;
    seenTokens.add(tokenKey);
    seenNames.add(nameKey);
    // The last successful login. An account that was written into the file by hand has none.
    result.push({ name, token, savedAt: Number(item?.savedAt) || null });
  }
  return result;
}
function findCaseInsensitiveKey(records, name) {
  const normalized = String(name || '').toLocaleLowerCase();
  return [...records.keys()].find((key) => String(key).toLocaleLowerCase() === normalized);
}
function renameAccountRecordMap(records, oldName, newName) {
  const oldKey = findCaseInsensitiveKey(records, oldName);
  const newKey = findCaseInsensitiveKey(records, newName);
  if (newKey && newKey !== oldKey) {
    const oldToken = connectionTokenKey(records.get(oldKey)?.token);
    const newToken = connectionTokenKey(records.get(newKey)?.token);
    if (!oldToken || oldToken !== newToken) return false;
    records.delete(oldKey);
    return true;
  }
  if (!oldKey) return true;
  const record = records.get(oldKey);
  records.delete(oldKey);
  records.set(String(newName), { ...record, name: String(newName) });
  return true;
}
function removeAccountRecordByName(records, name) {
  const normalized = String(name || '').toLocaleLowerCase();
  let removed = false;
  for (const key of [...records.keys()]) {
    if (String(key).toLocaleLowerCase() !== normalized) continue;
    records.delete(key);
    removed = true;
  }
  return removed;
}
function uniqueSavedAccountName(preferredName, token) {
  const base = String(preferredName || 'account').trim().slice(0, 48) || 'account';
  const tokenKey = connectionTokenKey(token);
  const conflicts = (candidate) => {
    const key = findCaseInsensitiveKey(savedAccountRecords, candidate);
    return !!key && connectionTokenKey(savedAccountRecords.get(key)?.token) !== tokenKey;
  };
  if (!conflicts(base)) return base;
  for (let suffix = 2; suffix < 10000; suffix += 1) {
    const ending = ` (${suffix})`;
    const candidate = `${base.slice(0, 48 - ending.length)}${ending}`;
    if (!conflicts(candidate)) return candidate;
  }
  return `account-${Date.now()}`;
}
// A Discord token starts with the id of its user, so an account is recognised
// also when Discord has replaced its token. Unknown formats give null.
function tokenUserId(token) {
  const id = Buffer.from(String(token || '').split('.')[0], 'base64').toString('latin1');
  return /^\d{17,20}$/.test(id) ? id : null;
}
/** The name of the saved entry this login belongs to, if that entry is not connected. */
function offlineSavedAccountName(userId, token) {
  const offline = [...savedAccountRecords.values()].filter((record) => !clients.has(record.name));
  const entry = offline.find((record) => connectionTokenKey(record.token) === connectionTokenKey(token))
    || offline.find((record) => userId && tokenUserId(record.token) === String(userId));
  return entry?.name || null;
}
function loadAccounts(dataDir = DATA_DIR) {
  // Uploaders may append a numeric suffix to duplicate filenames. Read every
  // compatible encrypted export and merge them rather than stopping at the
  // first file (which may contain only a partial account list).
  const accountFile = dataDir === DATA_DIR ? ACCOUNT_FILE : path.join(dataDir, 'accounts.enc');
  const readableFile = dataDir === DATA_DIR ? ACCOUNT_JSON_FILE : path.join(dataDir, 'accounts.json');
  const candidates = listDataFiles('accounts.enc', dataDir).map((file) => file.fullPath);
  if (!candidates.length) {
    accountStoreChecked = true;
    accountStoreUnreadable = false;
    console.warn(`[accounts] no saved account file found in ${dataDir}; expected accounts.enc (also accepts accounts.enc.txt)`);
    return [];
  }
  let lastError;
  let validFiles = 0;
  let unreadableFiles = 0;
  let recordsFromFiles = [];
  let requiresMigration = false;
  for (const file of candidates) {
    let fileLoaded = false;
    for (const key of persistenceKeyCandidates()) {
      try {
        const payload = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim());
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(payload.tag, 'base64url'));
        const plain = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64url')), decipher.final()]);
        const plaintext = plain.toString('utf8');
        const records = cleanAccountRecords(JSON.parse(plaintext));
        recordsFromFiles.push(...records);
        validFiles += 1;
        fileLoaded = true;
        if (file !== accountFile || key !== persistenceKey()) requiresMigration = true;
        break;
      } catch (error) { lastError = error; }
    }
    if (!fileLoaded) {
      unreadableFiles += 1;
      console.warn(`[accounts] unable to read compatible file ${path.basename(file)}; it was left unchanged`);
    }
  }
  if (validFiles) {
    accountStoreChecked = true;
    accountStoreUnreadable = unreadableFiles > 0;
    const records = cleanAccountRecords(recordsFromFiles);
    if (!accountStoreUnreadable && (requiresMigration || validFiles > 1)) saveAccounts(records, accountFile);
    if (!accountStoreUnreadable) {
      try { saveReadableAccountJson(records, readableFile); } catch (error) { console.warn('[accounts] unable to update readable account JSON:', error.message); }
    }
    console.log(`[accounts] loaded ${records.length} saved account${records.length === 1 ? '' : 's'} from ${validFiles} compatible encrypted file${validFiles === 1 ? '' : 's'}`);
    return records;
  }
  accountStoreChecked = true;
  accountStoreUnreadable = true;
  console.warn(`[accounts] saved accounts could not be restored from ${candidates.map((file) => path.basename(file)).join(', ')}: ${lastError?.message || 'unknown encryption or JSON error'}`);
  return [];
}
/** Every saved account, with the current name and token of the connected ones. */
function allAccountRecords() {
  const merged = new Map(savedAccountRecords);
  for (const [name, entry] of clients.entries()) {
    const previousName = findCaseInsensitiveKey(merged, name);
    if (previousName) merged.delete(previousName);
    merged.set(name, { name, token: entry.token, savedAt: entry.savedAt || Date.now() });
  }
  return cleanAccountRecords([...merged.values()]);
}
function persistConnectedAccounts(dataDir = DATA_DIR) {
  if (accountStoreUnreadable) {
    console.warn('[accounts] refusing to overwrite encrypted account files that could not be read; correct the data directory or encryption key first');
    return false;
  }
  try {
    const records = allAccountRecords();
    savedAccountRecords = new Map(records.map((item) => [item.name, item]));
    const accountFile = dataDir === DATA_DIR ? ACCOUNT_FILE : path.join(dataDir, 'accounts.enc');
    const readableFile = dataDir === DATA_DIR ? ACCOUNT_JSON_FILE : path.join(dataDir, 'accounts.json');
    saveAccounts(records, accountFile);
    try { saveReadableAccountJson(records, readableFile); } catch (error) { console.warn('[accounts] unable to update readable account JSON:', error.message); }
    if (dataDir === DATA_DIR) persistAccountSnapshots();
    return true;
  }
  catch (error) { console.warn('[accounts] unable to persist encrypted account file:', error.message); return false; }
}
function persistAccountSnapshots() {
  try {
    const active = buildAccountSnapshot([...clients.entries()].map(([name, entry]) => ({
      name,
      status: 'connected',
      savedAt: entry.savedAt,
    })), 'connected');
    const activeNames = new Set(active.map((item) => item.name.toLocaleLowerCase()));
    const failed = buildAccountSnapshot([...failedAccountRecords.values()]
      .filter((item) => !activeNames.has(String(item.name || '').toLocaleLowerCase())), 'failed');
    // These legacy filenames are retained for compatibility, but snapshots now
    // contain account metadata only. Credentials remain exclusively in accounts.enc.
    saveAccountSnapshot(ACTIVE_TOKENS_FILE, active);
    saveAccountSnapshot(FAILED_TOKENS_FILE, failed);
  } catch (error) {
    console.warn('[accounts] unable to persist active/failed token snapshots:', error.message);
  }
}
function recordFailedAccount(name, token, error, status = 'failed') {
  const normalizedToken = normalizeDiscordTokenInput(token);
  const normalizedName = String(name || '').trim().slice(0, 48) || `account-${failedAccountRecords.size + 1}`;
  if (!normalizedToken) return;
  failedAccountRecords.set(normalizedName, {
    name: normalizedName,
    token: normalizedToken,
    status,
    error: redact(error?.message || String(error || 'Connection failed')),
    savedAt: Date.now(),
    lastAttemptAt: Date.now(),
    // Discord said how long its limit lasts; the account is not tried before that.
    retryAt: status === 'rate-limited' ? Date.now() + discordRetryAfterMs(error) : 0,
  });
  persistAccountSnapshots();
  scheduleAccountRetry();
  emitLive('account.health.changed', { account: { name: normalizedName } });
}
function forgetPersistedAccount(name) {
  removeAccountRecordByName(savedAccountRecords, name);
  removeAccountRecordByName(failedAccountRecords, name);
  humanSuite.forgetAccount(name);
}

app.set('trust proxy', 1);
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'https:'], connectSrc: ["'self'"], fontSrc: ["'self'", 'https:', 'data:'], objectSrc: ["'none'"], baseUri: ["'self'"], frameAncestors: ["'none'"] } },
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// The connected accounts by name. Their tokens are also saved in accounts.enc and accounts.json.
const clients = new Map();
let startupRestorePromise = null;
const DEFAULT_ACCOUNT_LIMIT = 30;
function parseAccountLimit(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_ACCOUNT_LIMIT;
}
const limit = parseAccountLimit(process.env.Limit);
let pendingAccountConnectReservations = 0;
let savedAccountRecords = new Map();
const failedAccountRecords = new Map();
let accountStoreChecked = false;
let accountStoreUnreadable = false;
const connectingTokens = new Set();
const connectingAccountNames = new Set();
const voiceSessions = new Map();
const pendingVoiceLeaves = new Map();
// The room each account left with the `off` command, for `on`.
const roomsBeforeOff = new Map(); // Discord user id → { guildId, channelId, voiceState }
const rotations = new Map();
const stateCycles = new Map();
const voiceStateOperations = new Map();
const syntheticStreams = new Map();
const mediaStreamers = new Map();
const streamerOwners = new WeakMap();
const voiceTransportErrorHandlers = new WeakSet();
const guardedVoiceWebSockets = new WeakSet();
const voiceTransportErrorLogState = new Map();
const pendingMediaRestarts = new Map();
const mediaRestartAttempts = new Map();
const accountOperations = new Map();
const playingSessions = new Map();
const playingSafety = new Map();
const PLAYING_MIN_INTERACTION_GAP_MS = 2500;
const playingEvents = [];
const liveEvents = new EventEmitter();
liveEvents.setMaxListeners(0);
let liveEventSequence = 0;
const eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
eventLoopHistogram.enable();
const voiceGuildCatalogCache = new Map();
const playingChannelCatalogCache = new Map();
const pendingCatalogEvents = new Map();
const pendingVoiceStateChecks = new Map();
let sessionPersistTimer = null;
const accountLocks = new Map();
const MEDIA_SETTLE_DELAY_SETTING = process.env.MEDIA_SETTLE_DELAY_MS;
const MEDIA_SETTLE_DELAY_MS = MEDIA_SETTLE_DELAY_SETTING === undefined
  ? 800
  : Math.max(0, Math.min(4000, Number.isFinite(Number(MEDIA_SETTLE_DELAY_SETTING)) ? Number(MEDIA_SETTLE_DELAY_SETTING) : 800));
const MEDIA_JOIN_TIMEOUT_MS = Math.max(10000, Number(process.env.MEDIA_JOIN_TIMEOUT_MS || 20000));
const MEDIA_WEBRTC_TIMEOUT_MS = Math.max(6000, Number(process.env.MEDIA_WEBRTC_TIMEOUT_MS || 10000));
const MEDIA_STREAM_TIMEOUT_MS = Math.max(12000, Number(process.env.MEDIA_STREAM_TIMEOUT_MS || 20000));
const MEDIA_FAILURE_COOLDOWN_BASE_MS = 30_000;
const MEDIA_FAILURE_COOLDOWN_MAX_MS = 5 * 60 * 1000;
const MEDIA_CIRCUIT_FAILURE_THRESHOLD = 5;
const MEDIA_CIRCUIT_OPEN_MS = 15 * 60 * 1000;
const MEDIA_STEADY_AFTER_MS = 5 * 60 * 1000;
const MEDIA_GATEWAY_WAIT_MS = 5000;
// Saved accounts are all restored, but only a small number connect at once.
// This keeps 50+ accounts possible without opening every Gateway session at
// the same instant. REST preflight avoids sessions for revoked tokens.
const ACCOUNT_RESTORE_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.ACCOUNT_RESTORE_CONCURRENCY || 2)));
const ACCOUNT_RETRY_MS = Math.max(1000, Number(process.env.ACCOUNT_RETRY_MS || 5 * 60_000));
const ACCOUNT_CONNECT_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.ACCOUNT_CONNECT_CONCURRENCY || 2)));
const TOKEN_RECHECK_DELAY_MS = 1000;
const DISCORD_PREFLIGHT_TIMEOUT_MS = Math.max(3000, Math.min(15000, Number(process.env.DISCORD_PREFLIGHT_TIMEOUT_MS || 8000)));
// A single process-wide FIFO gate serializes media handshakes across accounts
// and callers. It covers setup/confirmation only, not the lifetime of a stream.
// Starts are spaced by one second by default; set MEDIA_START_GAP_MS=0 to disable the gap.
// One that hangs must not keep the other accounts waiting for its whole time.
const MEDIA_START_PATIENCE_MS = Math.max(0, Number(process.env.MEDIA_START_PATIENCE_MS ?? 5000));
const MEDIA_STARTS_AT_ONCE_MAX = 4;
const MEDIA_START_GAP_SETTING = process.env.MEDIA_START_GAP_MS;
const MEDIA_START_GAP_MS = MEDIA_START_GAP_SETTING === undefined
  ? 1000
  : Math.max(0, Math.min(60000, Number.isFinite(Number(MEDIA_START_GAP_SETTING)) ? Number(MEDIA_START_GAP_SETTING) : 1000));
const SYNTHETIC_VIDEO_FILE = path.join(DATA_DIR, 'synthetic-stream-black-v2.mp4');
const DISCORD_REQUEST_GAP_MS = Math.max(0, Number(process.env.DISCORD_REQUEST_GAP_MS || 120));
let nextDiscordRequestAt = 0;
const WATCHDOG_INTERVAL_MS = Math.max(5000, Number(process.env.VOICE_WATCHDOG_INTERVAL_MS || 10000));
const WATCHDOG_CONFIRMATION_MISSES = 2;
const WATCHDOG_REPAIR_COOLDOWN_MS = Math.max(10000, Number(process.env.VOICE_WATCHDOG_COOLDOWN_MS || 30000));
const AUTOMATION_CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.VOICE_AUTOMATION_CONCURRENCY || 2)));
const watchdogObservations = new Map();
const mediaDesired = new Map();
const mediaRunGenerations = new Map();
// Actions of the user that go ahead of a camera or Go Live that is connecting.
const actionsAheadOfMedia = new Map();
// Keep a failed primary stream handshake from being retried by every state
// cycle tick. Retrying a broken handshake immediately is both ineffective and
// causes the upstream voice library to retain transport listeners.
const primaryMediaFailures = new Map();
// Rooms this app is changing right now. Moves can overlap for one account, so
// each one is counted and only the last one to finish releases the account.
const pendingRoomMoves = new Map();
function beginRoomMove(name) {
  const key = String(name);
  pendingRoomMoves.set(key, (pendingRoomMoves.get(key) || 0) + 1);
}
function endRoomMove(name) {
  const key = String(name);
  const remaining = (pendingRoomMoves.get(key) || 0) - 1;
  if (remaining > 0) pendingRoomMoves.set(key, remaining);
  else pendingRoomMoves.delete(key);
}
// Accounts waiting for another try at getting back into their saved room.
const voiceRestoreTimers = new Map();
const VOICE_RESTORE_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
// Node fires a timer immediately when its delay exceeds a signed 32-bit integer
// (about 24.8 days). Clamp the wait; every caller re-checks its own deadline.
const MAX_TIMER_DELAY_MS = 2_147_483_647;
function timerDelay(milliseconds, minimum = 0) {
  const value = Number(milliseconds);
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(minimum, Number.isFinite(value) ? value : minimum));
}
const MAX_TASK_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
// Everything a task stores per account. Renaming and removing an account both
// use this list, so a field cannot be forgotten in one of them.
const TASK_ACCOUNT_FIELDS = ['accountPauseState', 'accountNextAt', 'pausedRemainingMs', 'accountTargets', 'accountStatus', 'accountStateIdx', 'accountPendingStateIdx', 'stateHistory', 'resumeVoiceByAccount', 'manualHolds'];
function taskIntervalMs(value, fallback) {
  const requested = Number(value);
  return Math.min(MAX_TASK_INTERVAL_MS, Math.max(1000, Number.isFinite(requested) && requested > 0 ? requested : fallback));
}
const timedRoomDepartureChecks = new Set();
const timedRoomRejoinTimers = new Map();
let watchdogRunning = false;
const mediaStartQueues = new Map();
let mediaStartSequence = 0;
const globalMediaStartQueue = [];
// Every start that is running, and the newest one while the next still waits for it.
const globalMediaStarts = new Set();
let globalMediaStartActive = null;
let globalMediaStartTimer = null;
let globalMediaStartNextAt = 0;

function ok(res, payload = {}) { return res.json({ success: true, ...payload }); }
function redact(value) { return String(value ?? '').replace(/(token|authorization|password|cookie)(["']?\s*[:=]\s*["']?)[^"',;\s}]+/gi, '$1$2[redacted]'); }
function fail(res, error, status = 200, payload = {}) {
  const message = redact(error?.message || String(error || 'Unknown error'));
  return res.status(status).json({ success: false, error: message, ...payload });
}
function discordErrorDetails(error, fallback = 'Discord request failed') {
  if (Number(error?.code) === 10006) return 'رابط الدعوة غير صالح أو منتهي الصلاحية. انسخ رابط دعوة جديدًا من السيرفر ثم أعد المحاولة. (Unknown Invite — 10006)';
  const code = error?.code == null ? '' : `Discord code ${String(error.code).slice(0, 40)}`;
  const status = Number(error?.status || error?.statusCode || error?.httpStatus);
  const statusText = Number.isInteger(status) && status >= 400 && status <= 599 && !String(error?.message || '').includes(`HTTP ${status}`) ? `HTTP ${status}` : '';
  const detail = error?.rawError?.message && error.rawError.message !== error.message ? String(error.rawError.message).slice(0, 500) : '';
  let validation = '';
  try { if (error?.rawError?.errors) validation = JSON.stringify(error.rawError.errors).slice(0, 700); } catch {}
  return redact([error?.message || fallback, detail, validation, code, statusText].filter(Boolean).join(' — ')).slice(0, 1200);
}
function parseCookies(req) { const result = {}; for (const part of String(req.headers.cookie || '').split(';')) { const separator = part.indexOf('='); if (separator < 1) continue; const key = part.slice(0, separator).trim(); const raw = part.slice(separator + 1).trim(); try { result[key] = decodeURIComponent(raw); } catch {} } return result; }
function authSignature(value, secret = process.env.APP_PASSWORD || 'disabled') { return crypto.createHmac('sha256', secret).update(value).digest('base64url'); }
function hashSecret(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function hashesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function isValidClientBindingRecord(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.passwordFingerprint === 'string'
    && value.passwordFingerprint.length > 0
    && typeof value.deviceHash === 'string'
    && value.deviceHash.length > 0
  );
}
function readClientBinding() {
  try {
    const value = JSON.parse(fs.readFileSync(CLIENT_BIND_FILE, 'utf8'));
    return isValidClientBindingRecord(value) ? value : null;
  } catch { return null; }
}
function isActiveClientBinding(binding) {
  return Boolean(
    process.env.CLIENT_PASSWORD
    && isValidClientBindingRecord(binding)
    && hashesEqual(binding.passwordFingerprint, hashSecret(process.env.CLIENT_PASSWORD))
  );
}
function writeClientBinding(value) {
  const temp = `${CLIENT_BIND_FILE}.tmp`;
  try {
    fs.mkdirSync(path.dirname(CLIENT_BIND_FILE), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temp, CLIENT_BIND_FILE);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw new Error(`Unable to save client binding: ${redact(error.message)}`);
  }
}
function makeAuthCookie(role, secret) { const stamp = String(Date.now()); return `${role}.${stamp}.${authSignature(stamp, secret)}`; }
function cookieMatches(raw, role, secret) { const [cookieRole, stamp, signature] = String(raw || '').split('.'); if (cookieRole !== role || !stamp || !signature || !/^\d+$/.test(stamp) || Date.now() - Number(stamp) > AUTH_TTL_MS) return false; return hashesEqual(authSignature(stamp, secret), signature); }
function hasValidAuth(req) {
  if (!AUTH_ENABLED) { req.authRole = 'owner'; return true; }
  const cookies = parseCookies(req); const raw = cookies[AUTH_COOKIE];
  if (process.env.APP_PASSWORD && cookieMatches(raw, 'owner', process.env.APP_PASSWORD)) { req.authRole = 'owner'; return true; }
  if (process.env.CLIENT_PASSWORD && cookieMatches(raw, 'client', process.env.CLIENT_PASSWORD)) {
    const binding = readClientBinding(); const device = cookies[CLIENT_DEVICE_COOKIE];
    if (isActiveClientBinding(binding) && device && hashesEqual(binding.deviceHash, hashSecret(device))) { req.authRole = 'client'; return true; }
  }
  return false;
}
function requireAuth(req, res, next) {
  if (hasValidAuth(req)) return next();
  return res.status(401).json({ success: false, error: 'Authentication required' });
}
function emitLive(type, payload = {}) { liveEvents.emit('event', { type, at: Date.now(), seq: ++liveEventSequence, ...payload }); }
const VOICE_GUILD_CATALOG_TTL_MS = 10 * 60 * 1000;
const VOICE_RECONCILE_INTERVAL_MS = Math.max(15000, Number(process.env.VOICE_RECONCILE_INTERVAL_MS || 30000));
function invalidateVoiceGuildCatalog(name) {
  if (name) voiceGuildCatalogCache.delete(name);
  else voiceGuildCatalogCache.clear();
  playingChannelCatalogCache.clear();
}
function clearConnectedAccountCache(name) {
  invalidateVoiceGuildCatalog(name);
  profileNitroCache.delete(String(name).toLocaleLowerCase());
  for (const [key, timer] of pendingVoiceStateChecks) {
    if (keyBelongsToAccount(key, name)) { clearTimeout(timer); pendingVoiceStateChecks.delete(key); }
  }
}
function scheduleCatalogEvent(guildId, account) {
  const key = String(guildId || '*');
  let pending = pendingCatalogEvents.get(key);
  if (!pending) {
    pending = { accounts: new Set(), timer: null };
    pending.timer = setTimeout(() => {
      pendingCatalogEvents.delete(key);
      emitLive('catalog.changed', { guildId: key === '*' ? null : key, accounts: [...pending.accounts] });
    }, 300);
    pending.timer.unref?.();
    pendingCatalogEvents.set(key, pending);
  }
  if (account) pending.accounts.add(account);
}
function scheduleSessionPersistence() {
  if (sessionPersistTimer) return;
  sessionPersistTimer = setTimeout(() => {
    sessionPersistTimer = null;
    try { persistSessions(); } catch (error) { console.warn('[voice] deferred session save failed:', redact(error?.message || error)); }
  }, 500);
  sessionPersistTimer.unref?.();
}
function accountHealth(name, entry) {
  const client = entry?.client;
  const status = client?.ws?.status;
  const ready = status === 0;
  const state = ready ? 'healthy' : status == null ? 'unknown' : 'degraded';
  return { name, state, credentialState: entry?.credentialState || null, gatewayStatus: status ?? null, username: client?.user?.tag || client?.user?.username || name, lastError: entry?.lastError || null, requiredAction: entry?.requiredAction || null, requestsRefused: !!entry?.requestsRefusedUntil, connectedAt: entry?.connectedAt || null, lastSeenAt: entry?.lastSeenAt || null };
}
function sessionKey(name, guildId) { return `${name}__${guildId}`; }
// Names may contain "__" themselves ("a" and "a__b"), so compare the whole name.
function keyBelongsToAccount(key, name) { return String(key).slice(0, String(key).lastIndexOf('__')) === String(name); }
function clearPendingVoiceLeave(name, guildId) {
  const key = sessionKey(name, guildId);
  const pending = pendingVoiceLeaves.get(key);
  if (pending?.timer) clearTimeout(pending.timer);
  const removed = pendingVoiceLeaves.delete(key);
  if (removed) persistAutomationTasks();
  return removed;
}
function schedulePendingVoiceLeaveRetry(pending) {
  if (!pending || pending.timer || pending.running) return;
  const delayMs = Math.min(60_000, 1000 * (2 ** Math.min(Number(pending.retryCount) || 0, 6)));
  pending.retryCount = (Number(pending.retryCount) || 0) + 1;
  pending.timer = setTimeout(() => {
    pending.timer = null;
    flushPendingVoiceLeavesForAccount(pending.name).catch((error) => logMediaEvent('warn', 'voice.leave_retry_failed', { account: pending.name, guildId: pending.guildId, error: error?.message || String(error) }));
  }, delayMs);
  pending.timer.unref?.();
  persistAutomationTasks();
}
function queuePendingVoiceLeave(name, guildId, channelId, voiceState = {}) {
  clearPendingVoiceLeave(name, guildId);
  const pending = { name: String(name), guildId: String(guildId), channelId: String(channelId), voiceState: normalizeVoiceState(voiceState), retryCount: 0, running: false, timer: null, queuedAt: Date.now() };
  pendingVoiceLeaves.set(sessionKey(name, guildId), pending);
  schedulePendingVoiceLeaveRetry(pending);
  persistAutomationTasks();
  return pending;
}
function restorePendingVoiceLeaves(records = []) {
  if (!Array.isArray(records)) return 0;
  let restored = 0;
  for (const item of records) {
    const name = String(item?.name || '').trim();
    const guildId = String(item?.guildId || '').trim();
    const channelId = String(item?.channelId || '').trim();
    if (!name || !guildId || !channelId) continue;
    const pending = {
      name, guildId, channelId, voiceState: normalizeVoiceState(item.voiceState || {}),
      retryCount: Math.max(0, Number(item.retryCount) || 0), running: false, timer: null,
      queuedAt: Number(item.queuedAt) || Date.now(),
    };
    const key = sessionKey(name, guildId);
    const previous = pendingVoiceLeaves.get(key);
    if (!previous || pending.queuedAt >= previous.queuedAt) {
      if (previous?.timer) clearTimeout(previous.timer);
      pendingVoiceLeaves.set(key, pending);
      schedulePendingVoiceLeaveRetry(pending);
      restored += 1;
    }
  }
  return restored;
}
function disconnectPrimaryVoiceLocally(client) {
  const connection = client?.voice?.connection;
  if (!connection) return false;
  try { connection._disconnect?.(); } catch {}
  try { if (client.voice.connection === connection) client.voice.connection = null; } catch {}
  return true;
}
async function flushPendingVoiceLeavesForAccount(name) {
  const client = getClient(name);
  const pending = [...pendingVoiceLeaves.values()].filter((item) => item.name === String(name));
  if (!pending.length) return [];
  const results = [];
  for (const item of pending) {
    const result = await withAccountLock(item.name, async () => {
      if (item.running || pendingVoiceLeaves.get(sessionKey(item.name, item.guildId)) !== item) return null;
      if (item.timer) { clearTimeout(item.timer); item.timer = null; }
      const currentClient = getClient(item.name);
      const shard = getGatewayShard(currentClient);
      if (!currentClient || !shard || shard.status !== 0) {
        schedulePendingVoiceLeaveRetry(item);
        return { name: item.name, ok: false, pendingGateway: true };
      }
      const current = readGatewayVoiceState(currentClient, item.guildId);
      if (current?.channelId && String(current.channelId) !== item.channelId) {
        clearPendingVoiceLeave(item.name, item.guildId);
        logMediaEvent('info', 'voice.leave_cancelled_target_changed', { account: item.name, guildId: item.guildId, requestedChannelId: item.channelId, currentChannelId: current.channelId });
        return { name: item.name, ok: true, cancelled: true, reason: 'Account moved to another room before the queued leave ran' };
      }
      if (!current?.channelId) {
        clearPendingVoiceLeave(item.name, item.guildId);
        removeSessionsForAccount(item.name, item.guildId);
        return { name: item.name, ok: true, alreadyLeft: true };
      }
      item.running = true;
      let sent;
      try { sent = await sendVoiceOpConfirmed(currentClient, item.guildId, null, {}, 3000); }
      finally { item.running = false; }
      if (sent.ok) {
        clearPendingVoiceLeave(item.name, item.guildId);
        removeSessionsForAccount(item.name, item.guildId);
        logMediaEvent('info', 'voice.leave_completed_after_gateway_reconnect', { account: item.name, guildId: item.guildId, channelId: item.channelId, elapsedMs: Date.now() - item.queuedAt });
        return { name: item.name, ok: true };
      }
      schedulePendingVoiceLeaveRetry(item);
      logMediaEvent('warn', 'voice.leave_confirmation_pending', { account: item.name, guildId: item.guildId, channelId: item.channelId, error: sent.error });
      return { name: item.name, ok: false, pendingGateway: true, error: sent.error };
    });
    if (result) results.push(result);
  }
  return results;
}
function cleanAccounts(accounts) {
  const values = Array.isArray(accounts) ? accounts : [accounts];
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 500);
}
function parseDiscordInviteCode(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('A Discord invite URL or code is required');
  if (raw.length > 2048) throw new Error('Discord invite input is too long');
  if (/^[A-Za-z0-9_-]{2,100}$/.test(raw)) return raw;
  let url;
  try { url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); }
  catch { throw new Error('Invalid invite URL; use discord.gg/... or discord.com/invite/...'); }
  const host = url.hostname.toLowerCase();
  if (!['discord.gg', 'www.discord.gg', 'discord.com', 'www.discord.com', 'discordapp.com', 'www.discordapp.com'].includes(host)) {
    throw new Error('Only Discord invite URLs are allowed');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const code = host.endsWith('discord.gg') ? parts[0] : (parts[0]?.toLowerCase() === 'invite' ? parts[1] : '');
  if (!/^[A-Za-z0-9_-]{2,100}$/.test(code || '')) {
    throw new Error('Invalid invite URL; use discord.gg/... or discord.com/invite/...');
  }
  return code;
}
function normalizeVoiceState(state = {}) {
  return { selfMute: !!state.selfMute, selfDeaf: !!state.selfDeaf, selfVideo: !!state.selfVideo, selfStream: !!state.selfStream };
}
function normalizeExclusiveVoiceState(state = {}) {
  const requested = normalizeVoiceState(state);
  // A rotation item represents one mode, not a patch over the previous mode.
  // Media modes also explicitly clear mute/deafen so Discord cannot retain a
  // stale voice flag while the streamer is being started.
  if (requested.selfStream) return { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: true };
  if (requested.selfVideo) return { selfMute: false, selfDeaf: false, selfVideo: true, selfStream: false };
  if (requested.selfDeaf) return { selfMute: false, selfDeaf: true, selfVideo: false, selfStream: false };
  if (requested.selfMute) return { selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false };
  return { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false };
}
// Voice presence without media: at most one of deafen or mute.
function voiceRecoveryState(desiredState = {}) {
  return { ...normalizeExclusiveVoiceState(desiredState), selfVideo: false, selfStream: false };
}
function hasVoiceFlags(state = {}) {
  return !!(state.selfMute || state.selfDeaf || state.selfVideo || state.selfStream);
}
function mergeVoiceState(current = {}, requested = {}) {
  const merged = { ...normalizeVoiceState(current) };
  for (const key of ['selfMute', 'selfDeaf', 'selfVideo', 'selfStream']) {
    if (typeof requested?.[key] === 'boolean') merged[key] = requested[key];
  }
  return normalizeExclusiveVoiceState(merged);
}
function randomStateIndex(states, previous = -1) {
  const count = Array.isArray(states) ? states.length : 0;
  if (!count) return 0;
  if (count === 1) return 0;
  const choices = Array.from({ length: count }, (_, index) => index).filter((index) => index !== previous);
  return choices[Math.floor(Math.random() * choices.length)];
}
const sameVoiceState = (a, b) => ['selfMute', 'selfDeaf', 'selfVideo', 'selfStream'].every((key) => !!a?.[key] === !!b?.[key]);
function nextStateIndex(states, history = []) {
  const count = Array.isArray(states) ? states.length : 0;
  if (!count) return 0;
  const used = new Set((Array.isArray(history) ? history : []).filter((index) => Number.isInteger(index) && index >= 0 && index < count));
  const available = Array.from({ length: count }, (_, index) => index).filter((index) => !used.has(index));
  const choices = available.length ? available : Array.from({ length: count }, (_, index) => index).filter((index) => index !== history.at(-1));
  return choices[Math.floor(Math.random() * choices.length)];
}
function compactStateHistory(states, history = []) {
  const count = Array.isArray(states) ? states.length : 0;
  if (!count || !Array.isArray(history)) return [];
  const currentCycle = new Set();
  for (const index of history) {
    if (!Number.isInteger(index) || index < 0 || index >= count) continue;
    if (currentCycle.size === count) currentCycle.clear();
    if (currentCycle.has(index)) currentCycle.delete(index);
    currentCycle.add(index);
  }
  return [...currentCycle];
}
async function recoverVoiceAfterStateFailure(name, guildId, current) {
  const client = getClient(name);
  if (!client || !current?.channelId) return { ok: false, error: 'No confirmed voice session to recover' };
  const room = currentVoiceRoom(client);
  if (room && room.channelId !== String(current.channelId)) return { ok: false, error: 'The account has moved to another voice room' };
  // Recovery restores the same voice room. Leaving it here invalidates the
  // session/token that the following OP4 needs and turns a recoverable media
  // failure into a guaranteed voice-state confirmation timeout.
  // Keep the already scheduled retry alive; this cleanup only restores flags.
  stopSyntheticStream(name, { leaveVoice: false, invalidate: false, preserveRestartState: true, preservePendingRestart: true });
  const target = validateTarget(client, guildId, current.channelId);
  if (!target.ok) return { ok: false, error: target.error };
  const recoveryState = voiceRecoveryState(current);
  const restored = await sendVoiceOpConfirmed(client, guildId, current.channelId, {
    ...recoveryState,
  }, 4500);
  if (restored.ok) {
    Object.assign(current, recoveryState, { updatedAt: Date.now() });
    const saved = voiceSessions.get(sessionKey(name, guildId));
    if (saved) Object.assign(saved, recoveryState, { updatedAt: current.updatedAt });
    persistSessions();
  }
  return restored;
}
async function executeQuickVoiceControlForAccount(name, guildId, requestedState, { isCurrent = () => true, operationType = 'state' } = {}) {
  if (!isCurrent()) return { name, ok: false, stale: true, error: 'Voice operation was stopped or superseded' };
  if (pendingRoomMoves.has(name)) return { name, ok: false, deferred: true, error: 'Voice state deferred while the account is moving rooms' };
  const client = getClient(name);
  if (!client) return { name, ok: false, error: 'Account is not connected' };
  const key = sessionKey(name, guildId);
  const saved = voiceSessions.get(key);
  // A saved session only stands in while Discord's state is unknown. Otherwise
  // a mute click on an account that was kicked would silently re-join the room.
  const observed = confirmedVoiceState(client, guildId);
  const active = syntheticStreams.get(name);
  const current = {
    ...(observed || saved || {}),
    selfStream: active?.mediaKind === 'go-live' || !!observed?.selfStream || (!observed && !!saved?.selfStream),
    selfVideo: active?.mediaKind === 'camera' || !!observed?.selfVideo || (!observed && !!saved?.selfVideo),
  };
  if (!current.channelId) return { name, ok: false, error: 'Account is not currently in a voice channel' };
  if (!saved && current.channelId) voiceSessions.set(key, { name, guildId, ...current });
  const operation = beginAccountOperation(name, guildId, operationType);
  try {
    // Modes are exclusive. A mode that is switched on replaces the current one
    // (mute used to be accepted and then ignored while a stream was running);
    // switching a mode off keeps whatever else is on.
    const switchingOn = Object.values(normalizeVoiceState(requestedState)).includes(true);
    const next = switchingOn ? normalizeExclusiveVoiceState(requestedState) : mergeVoiceState(current, requestedState);
    const activeKind = next.selfStream ? 'go-live' : next.selfVideo ? 'camera' : null;
    operation.mediaKind = activeKind;
    if (activeKind && active?.mediaKind === activeKind
        && mediaTransportReadyForTarget(name, guildId, current.channelId, activeKind, active, client)) {
      const gatewayMatches = observed?.channelId === current.channelId
        && (activeKind === 'camera' ? observed.selfVideo === true && observed.selfStream !== true : observed.selfStream === true && observed.selfVideo !== true)
        && observed.selfDeaf !== true;
      const confirmed = gatewayMatches
        ? { ok: true }
        : await sendVoiceOpConfirmed(client, guildId, current.channelId, next, 1500);
      logMediaEvent('info', 'media.active_reused', { account: name, guildId, channelId: current.channelId, mediaKind: activeKind, transportVerified: true, stateConfirmed: confirmed.ok });
      // Keep a working transport even if Discord's gateway echo is late. A
      // repeated click/request must never stop and recreate already-live media.
      Object.assign(current, readGatewayVoiceState(client, guildId) || {}, next, { name, guildId, updatedAt: Date.now() });
      voiceSessions.set(key, current);
      persistSessions();
      return { name, ok: true, verifiedActive: true, stateConfirmed: confirmed.ok, error: null };
    }
    // Every new state request supersedes a pending media recovery, even if the
    // failed stream has already cleaned itself up and no active transport remains.
    stopSyntheticStream(name, { leaveVoice: false });
    // A plain mute/deafen change does not need a zero-state reset when the
    // authoritative/current state has no media. Send its requested OP4 once.
    // Enabling media or replacing/stopping an active media transport still
    // requires the complete confirmed reset barrier before the next mode.
    if (mediaResetRequired(next, current, !!active)) {
      const cleared = await clearVoiceFlags(client, guildId, current.channelId, current);
      if (!cleared.ok) return { name, ok: false, error: `Unable to clear previous voice state: ${cleared.error}` };
    }
    if (!isCurrent()) return { name, ok: false, stale: true, error: 'Voice operation was stopped or superseded' };
    await waitForMediaSettle(next, current);
    if (!isCurrent()) return { name, ok: false, stale: true, error: 'Voice operation was stopped or superseded' };
    let result;
    if (next.selfStream || next.selfVideo) {
      result = await startSyntheticStream(name, guildId, next.selfStream ? 'go-live' : 'camera', next);
      // Back to the mute/deafen the account had before the failed start.
      if (!result.ok && !result.cancelled) await recoverVoiceAfterStateFailure(name, guildId, current);
    } else {
      result = await sendVoiceOpConfirmed(client, guildId, current.channelId, next, 6000);
    }
    if (!operationIsCurrent(operation)) return { name, ok: false, stale: true, error: 'State operation was superseded by a newer request' };
    // A room move ended this start; the same state is applied in the new room.
    if (result.cancelled && pendingRoomMoves.has(name)) return { name, ok: false, deferred: true, error: 'Voice state deferred while the account is moving rooms' };
    if (result.ok) {
      const actual = readGatewayVoiceState(client, guildId);
      Object.assign(current, actual || {}, next, { name, guildId, updatedAt: Date.now() });
      voiceSessions.set(key, current);
      persistSessions();
    }
    return { name, ok: result.ok, cancelled: result.cancelled === true, verifiedActive: result.verifiedActive === true, permissionDenied: result.permissionDenied === true, cooldown: result.cooldown === true, retryAfterMs: Number(result.retryAfterMs || 0), error: result.ok ? null : result.error };
  } finally {
    endAccountOperation(operation);
  }
}
async function executeStateForAccount(name, task, requestedState, expectedRunToken = null) {
  const taskIsCurrent = () => task.active !== false && !(task.pausedAccounts || []).includes(name)
    && (expectedRunToken == null || task.runToken === expectedRunToken);
  const exactState = Object.fromEntries(['selfMute', 'selfDeaf', 'selfVideo', 'selfStream'].map((key) => [key, requestedState?.[key] === true]));
  return executeQuickVoiceControlForAccount(name, task.guildId, exactState, { isCurrent: taskIsCurrent, operationType: 'cycle' });
}
function stateCycleIndexForAccount(task, name) {
  const states = Array.isArray(task?.states) ? task.states : [];
  if (!states.length) return -1;
  const pendingIndex = Number(task.accountPendingStateIdx?.[name]);
  if (Number.isInteger(pendingIndex) && pendingIndex >= 0 && pendingIndex < states.length) return pendingIndex;
  const savedIndex = Number(task.accountStateIdx?.[name]);
  if (Number.isInteger(savedIndex) && savedIndex >= 0 && savedIndex < states.length) return savedIndex;
  const history = task.stateHistory?.[name];
  const lastIndex = Array.isArray(history) ? Number(history.at(-1)) : NaN;
  if (Number.isInteger(lastIndex) && lastIndex >= 0 && lastIndex < states.length) return lastIndex;
  const sharedIndex = Number(task.currentStateIdx);
  return Number.isInteger(sharedIndex) && sharedIndex >= 0 && sharedIndex < states.length ? sharedIndex : 0;
}
function stateCycleStateForAccount(task, name) {
  const index = stateCycleIndexForAccount(task, name);
  return index >= 0 ? task.states[index] : null;
}
function recordSuccessfulCycleState(task, name, index, succeeded) {
  if (!succeeded || !Number.isInteger(index) || index < 0 || index >= task.states.length) return false;
  task.stateHistory ||= {};
  task.accountStateIdx ||= {};
  task.accountPendingStateIdx ||= {};
  task.stateHistory[name] = compactStateHistory(task.states, [...(task.stateHistory[name] || []), index]);
  task.accountStateIdx[name] = index;
  delete task.accountPendingStateIdx[name];
  return true;
}
async function restoreStateCycleAccount(name, task, expectedRunToken = task?.runToken) {
  if (task?.active === false || (expectedRunToken != null && task.runToken !== expectedRunToken)) return { name, ok: false, stale: true, error: 'State cycle is no longer active' };
  let session = voiceSessions.get(sessionKey(name, task.guildId));
  if (!session?.channelId) return { name, ok: false, error: 'No saved voice room to resume this state cycle' };
  if (String(readGatewayVoiceState(getClient(name), task.guildId)?.channelId || '') !== String(session.channelId)) {
    const joined = await moveAccount(name, task.guildId, session.channelId, { ...normalizeVoiceState(session), operationType: 'cycle' });
    if (!joined.ok) return { name, ok: false, error: `Unable to restore saved voice room: ${joined.error || 'voice reconnect failed'}` };
    session = voiceSessions.get(sessionKey(name, task.guildId)) || session;
  }
  const desiredState = stateCycleStateForAccount(task, name);
  if (!desiredState) return { name, ok: false, error: 'State cycle has no saved state to resume' };
  return withAccountLock(name, () => executeStateForAccount(name, task, desiredState, expectedRunToken));
}
let automationTaskPersistenceSuppressed = false;
// While the app starts, the saved tasks wait here until all accounts are in.
let tasksToRestore = null;
async function withAutomationTaskPersistenceSuppressed(operation) {
  const wasSuppressed = automationTaskPersistenceSuppressed;
  automationTaskPersistenceSuppressed = true;
  let completed = false;
  try {
    const result = await operation();
    completed = true;
    return result;
  } finally {
    automationTaskPersistenceSuppressed = wasSuppressed;
    if (!wasSuppressed && completed) persistAutomationTasks();
  }
}
function persistAutomationTasks() {
  if (automationTaskPersistenceSuppressed) return false;
  return writeAutomationTasks({
    rotations: [...rotations.values()].map(({ timer, running, addingAccounts, ...task }) => task),
    stateCycles: [...stateCycles.values()].map(({ timer, running, addingAccounts, ...task }) => task),
    pendingVoiceLeaves: [...pendingVoiceLeaves.values()].map(({ timer, running, ...item }) => item),
    roomsBeforeOff: [...roomsBeforeOff].map(([userId, room]) => ({ userId, ...room })),
    timedRoomOverride: timedRoomOverride ? {
      guildId: timedRoomOverride.guildId, channelId: timedRoomOverride.channelId,
      accounts: timedRoomOverride.accounts, previousRooms: timedRoomOverride.previousRooms, startedAt: timedRoomOverride.startedAt, endsAt: timedRoomOverride.endsAt,
      tasks: timedRoomOverride.tasks.map(({ task, account, kind, wasPaused }) => ({ taskId: task.id, account, kind, wasPaused })),
    } : null,
  });
}
function writeAutomationTasks(tasks) {
  const payload = { version: 1, ...tasks, savedAt: Date.now() };
  const temp = `${AUTOMATION_TASKS_FILE}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(payload, null, 2), { mode: 0o600 }); fs.renameSync(temp, AUTOMATION_TASKS_FILE); return true; } catch (error) { try { fs.rmSync(temp, { force: true }); } catch {} console.warn('[automation] unable to persist tasks:', error.message); }
}
/** An account that is removed while the app starts must not come back with the saved tasks. */
function removeAccountFromSavedTasks(saved, name, userId) {
  for (const task of [...saved.rotations, ...saved.stateCycles]) forgetTaskAccount(task, name);
  saved.pendingVoiceLeaves = saved.pendingVoiceLeaves.filter((leave) => leave?.name !== name);
  saved.roomsBeforeOff = saved.roomsBeforeOff.filter((room) => String(room?.userId) !== userId);
  const timed = saved.timedRoomOverride;
  if (timed) {
    timed.accounts = (timed.accounts || []).filter((account) => account !== name);
    timed.tasks = (timed.tasks || []).filter(({ account }) => account !== name);
    if (!timed.accounts.length) saved.timedRoomOverride = null;
  }
  writeAutomationTasks(saved);
}
function loadAutomationTasks() {
  const merged = { rotations: [], stateCycles: [], pendingVoiceLeaves: [], roomsBeforeOff: [], timedRoomOverride: null };
  let pendingLeavesSnapshotAt = -Infinity;
  let roomsBeforeOffSnapshotAt = -Infinity;
  let timedOverrideSnapshotAt = -Infinity;
  const mergeById = (current, incoming) => {
    const keyFor = (item, index) => String(item?.id || (item?.name && item?.guildId ? `${item.name}__${item.guildId}` : `legacy-${index}`));
    const items = new Map(current.map((item, index) => [keyFor(item, index), item]));
    for (const [index, item] of incoming.entries()) if (item && typeof item === 'object') items.set(keyFor(item, index), item);
    return [...items.values()];
  };
  for (const file of listDataFiles('automation-tasks.json').reverse()) {
    try {
      const value = JSON.parse(fs.readFileSync(file.fullPath, 'utf8').replace(/^\uFEFF/, '').trim());
      if (!value || typeof value !== 'object') continue;
      merged.rotations = mergeById(merged.rotations, Array.isArray(value.rotations) ? value.rotations : []);
      merged.stateCycles = mergeById(merged.stateCycles, Array.isArray(value.stateCycles) ? value.stateCycles : []);
      const snapshotAt = Number(value.savedAt) || file.mtimeMs;
      if (Array.isArray(value.pendingVoiceLeaves) && snapshotAt >= pendingLeavesSnapshotAt) {
        merged.pendingVoiceLeaves = value.pendingVoiceLeaves;
        pendingLeavesSnapshotAt = snapshotAt;
      }
      if (Array.isArray(value.roomsBeforeOff) && snapshotAt >= roomsBeforeOffSnapshotAt) {
        merged.roomsBeforeOff = value.roomsBeforeOff;
        roomsBeforeOffSnapshotAt = snapshotAt;
      }
      if (snapshotAt >= timedOverrideSnapshotAt) {
        merged.timedRoomOverride = value.timedRoomOverride || null;
        timedOverrideSnapshotAt = snapshotAt;
      }
    } catch (error) { console.warn(`[automation] saved tasks could not be restored from ${file.name}:`, error.message); }
  }
  return merged;
}
function persistPlayingSessions() {
  const safe = [...playingSessions.values()].map(({ timer, running, ...session }) => session);
  const temp = `${PLAYING_FILE}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(safe, null, 2), { mode: 0o600 }); fs.renameSync(temp, PLAYING_FILE); return true; } catch (error) { try { fs.rmSync(temp, { force: true }); } catch {} console.warn('[playing] unable to persist sessions:', error.message); }
}
function loadPlayingSessions() {
  const sessions = new Map();
  for (const file of listDataFiles('playing-sessions.json').reverse()) {
    try {
      const value = JSON.parse(fs.readFileSync(file.fullPath, 'utf8').replace(/^\uFEFF/, '').trim());
      if (!Array.isArray(value)) continue;
      for (const session of value) if (session?.account) sessions.set(playingKey(session.account), session);
    } catch (error) { console.warn(`[playing] saved sessions could not be restored from ${file.name}:`, error.message); }
  }
  return [...sessions.values()];
}
function logPlayingEvent(event, details = {}) { const record = { time: new Date().toISOString(), event, ...details }; playingEvents.unshift(record); playingEvents.splice(500); try { appendEventLog(PLAYING_LOG_FILE, record); } catch {} emitLive(`playing.${event}`, details); }
function readPlayingEvents() { try { const saved = readEventLog(PLAYING_LOG_FILE, 500).reverse(); if (saved.length) return saved; } catch {} return [...playingEvents]; }
function cleanPlayingSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.map((step) => { const button = String(step?.button || '').trim().slice(0, 80); return { button, buttons: button.split(/[|,]/).map((item) => item.trim()).filter(Boolean).slice(0, 10), messageId: String(step?.messageId || '').trim().slice(0, 40), customId: String(step?.customId || '').trim().slice(0, 100), phrase: String(step?.phrase || '').trim().slice(0, 500) }; }).filter((step) => step.button).slice(0, 30);
}
function playingKey(account) { return String(account || ''); }
// New and edited messages wake a session at once (wakePlaying). The interval is only
// the check for older messages, and each check is a request to Discord.
const PLAYING_DEFAULT_INTERVAL_MS = 60_000;
// Version 2: the check is made every minute; before it was every 5 seconds.
const PLAYING_SETUP_VERSION = 2;
// The wait before the next button that is already there, in the same message.
const PLAYING_NEXT_BUTTON_MS = 5000;
function playingIntervalMs(value) { return Math.max(1500, Math.min(24 * 60 * 60 * 1000, Number(value) || PLAYING_DEFAULT_INTERVAL_MS)); }
// A setup that still has the old default gets the new one, once. Whoever chooses
// 5 seconds after that keeps them.
function savedPlayingIntervalMs(saved) {
  const hasOldDefault = Number(saved.intervalMs) === 5000 && !(Number(saved.version) >= PLAYING_SETUP_VERSION);
  return playingIntervalMs(hasOldDefault ? PLAYING_DEFAULT_INTERVAL_MS : saved.intervalMs);
}
function pickPlayingPhrase(value) {
  const choices = String(value || '').split('|').map((item) => item.trim()).filter(Boolean);
  return choices.length ? choices[Math.floor(Math.random() * choices.length)] : '';
}
async function waitForDiscordRequestSlot() {
  const now = Date.now();
  const scheduled = Math.max(now, nextDiscordRequestAt);
  nextDiscordRequestAt = scheduled + DISCORD_REQUEST_GAP_MS;
  if (scheduled > now) await new Promise((resolve) => setTimeout(resolve, scheduled - now));
}
function componentLabel(component) { const label = component?.label || component?.data?.label || ''; const emoji = component?.emoji || component?.data?.emoji; const emojiName = typeof emoji === 'string' ? emoji : emoji?.name || emoji?.id || ''; return `${String(label).trim()} ${String(emojiName).trim()}`.trim(); }
function messageButtons(message) { return (message?.components || []).flatMap((row) => row?.components || []).filter((component) => String(component?.type || '').toUpperCase() === 'BUTTON' || component?.type === 2); }
function normalizePlayingButton(value) { return String(value || '').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase(); }
async function dispatchPlayingButton(message, customId, details, canContinue = () => true) {
  if (!canContinue()) return { ok: false, stopped: true, error: 'Playing session stopped before click' };
  const client = message?.client;
  if (client?.api?.interactions?.post && client.sessionId && message?.resolveComponent) {
    const button = message.resolveComponent(customId);
    if (!button || button.type !== 'BUTTON' || button.disabled) {
      const error = !button ? 'BUTTON_NOT_FOUND' : 'BUTTON_CANNOT_CLICK';
      logPlayingEvent('button.click.failed', { ...details, error });
      return { ok: false, skip: true, error };
    }
    const nonce = SnowflakeUtil.generate();
    const interaction = Util.createPromiseInteraction(client, nonce, 5000, true, message);
    // Consume the waiter if Discord rejects the REST request before an app
    // response arrives. This library's Message.clickButton() fires the REST
    // request without returning it, which otherwise leaks Invalid Form Body
    // as an unhandled rejection and floods the service logs.
    interaction.catch(() => {});
    const data = {
      type: Constants.InteractionTypes.MESSAGE_COMPONENT,
      nonce,
      guild_id: message.guildId,
      channel_id: message.channelId,
      message_id: message.id,
      application_id: message.applicationId ?? message.author?.id,
      session_id: client.sessionId,
      message_flags: message.flags?.bitfield ?? 0,
      data: { component_type: Constants.MessageComponentTypes.BUTTON, custom_id: button.customId },
    };
    try {
      await client.api.interactions.post({ data });
    } catch (error) {
      const errorText = error?.message || String(error);
      const invalidComponent = isRecoverableDiscordInteractionError(error);
      const rateLimited = error?.status === 429 || /429|rate.?limit|too many requests/i.test(errorText);
      logPlayingEvent(rateLimited ? 'safety.rate-limited' : invalidComponent ? 'button.click.invalid_component' : 'button.click.failed', { ...details, code: error?.code ?? null, error: errorText });
      return { ok: false, skip: true, invalidComponent, rateLimited, error: errorText };
    }
    const response = await Promise.race([
      interaction.then(() => ({ responded: true })).catch((error) => ({ error })),
      new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 1500)),
    ]);
    if (response.timedOut) { logPlayingEvent('button.click.no-response', { ...details, error: 'No response from Application; interaction was dispatched' }); return { ok: true, noResponse: true }; }
    if (response.error) { const error = response.error.message || String(response.error); const rateLimited = response.error.status === 429 || /429|rate.?limit|too many requests/i.test(error); logPlayingEvent(rateLimited ? 'safety.rate-limited' : 'button.click.failed', { ...details, error }); return { ok: false, skip: true, rateLimited, error }; }
    return { ok: true, responded: true };
  }
  let interaction;
  try { interaction = message.clickButton(customId); } catch (error) { const messageText = error.message || String(error); const rateLimited = error.status === 429 || /429|rate.?limit|too many requests/i.test(messageText); logPlayingEvent(rateLimited ? 'safety.rate-limited' : 'button.click.failed', { ...details, error: messageText }); return { ok: false, skip: true, rateLimited, error: messageText }; }
  const response = await Promise.race([
    Promise.resolve(interaction).then(() => ({ responded: true })).catch((error) => ({ error })),
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 1500)),
  ]);
  if (response.timedOut) { logPlayingEvent('button.click.no-response', { ...details, error: 'No response from Application; interaction was dispatched' }); return { ok: true, noResponse: true }; }
  if (response.error) { const error = response.error.message || String(response.error); const rateLimited = response.error.status === 429 || /429|rate.?limit|too many requests/i.test(error); logPlayingEvent(rateLimited ? 'safety.rate-limited' : 'button.click.failed', { ...details, error }); return { ok: false, skip: true, rateLimited, error }; }
  return { ok: true, responded: true };
}
// The buttons of the message that the session has to press.
function matchPlayingButtons(message, session) {
  const matches = [];
  for (const component of messageButtons(message)) {
    const customId = String(component.customId ?? component.custom_id ?? '').trim();
    if (component.disabled || !customId) continue;
    const key = `${message.id}:${customId}`;
    const label = componentLabel(component);
    const rawLabel = component?.label || component?.data?.label || '';
    const normalizedLabel = normalizePlayingButton(label);
    const normalizedRawLabel = normalizePlayingButton(rawLabel);
    const labelWithoutLeadingEmoji = normalizedRawLabel.replace(/^(?:[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]\s*)+/u, '').trim();
    // Never use substring matching here: with buttons such as "Join",
    // "Join now", and "Re-join", a partial match can click the wrong one.
    const stepIndex = session.steps.findIndex((step) => {
      if (step.customId) return customId === step.customId;
      const requested = (step.buttons || [step.button]).map(normalizePlayingButton).filter(Boolean);
      return requested.some((wanted) => normalizedRawLabel === wanted || normalizedLabel === wanted || labelWithoutLeadingEmoji === wanted);
    });
    if (stepIndex >= 0) matches.push({ message, customId, key, label, step: session.steps[stepIndex], stepIndex });
  }
  return matches;
}
// The same button is never pressed twice in a row.
const isNextPlayingButton = ({ key }, session) => key !== session.lastActionKey;
async function findAnyPlayingButton(channel, session, canContinue = () => true) {
  if (!canContinue()) return null;
  await waitForDiscordRequestSlot();
  if (!canContinue()) return null;
  const messages = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  if (!canContinue()) return null;
  if (!messages) return null;
  const entries = [...messages.values()].sort((a, b) => Number(b.createdTimestamp || 0) - Number(a.createdTimestamp || 0));
  session.lastScan = entries.slice(0, 10).map((message) => ({ messageId: String(message.id), labels: messageButtons(message).map(componentLabel).filter(Boolean) }));
  const candidates = entries.filter((message) => !session.lastActionAt || Number(message.createdTimestamp || 0) > Number(session.lastActionAt));
  const sameMessage = session.lastMessageId ? entries.filter((message) => String(message.id) === String(session.lastMessageId)) : [];
  const orderedMessages = [...candidates, ...sameMessage.filter((message) => !candidates.includes(message))];
  for (const message of orderedMessages) {
    const buttons = matchPlayingButtons(message, session).filter(({ key }) => !session.pressedKeys?.includes(key));
    const next = buttons.find((button) => isNextPlayingButton(button, session));
    if (!next) continue;
    session.moreButtons = buttons.length > 1;
    return next;
  }
  return null;
}
function stopPlayingSession(account, reason = 'manual') { const session = playingSessions.get(playingKey(account)); if (!session) return false; session.active = false; session.status = 'stopped'; session.startDelayMs = 0; session.runToken = Number(session.runToken || 0) + 1; clearTimeout(session.timer); session.timer = null; persistPlayingSessions(); logPlayingEvent('stopped', { account, reason }); return true; }
function skipPlayingStep(session, step, stepIndex, found, details = {}) { session.lastActionAt = Date.now(); if (found?.message?.id) session.lastMessageId = String(found.message.id); session.currentIndex = (stepIndex + 1) % session.steps.length; session.lastAction = { button: step.button, phrase: null, skipped: true, clickFailed: true, error: details.error || '', at: Date.now() }; return { ok: true, skipped: true, clickFailed: true, button: step.button, error: details.error || '' }; }
async function sendPlayingPhrase(session, canContinue = () => true) {
  const entry = clients.get(session.account); const client = entry?.client;
  if (!client) return { ok: false, error: 'Account is not connected' };
  const safety = playingSafety.get(session.account) || 0; if (Date.now() < safety) { const waitMs = safety - Date.now(); logPlayingEvent('safety.cooldown', { account: session.account, waitMs }); return { ok: false, waiting: true, safety: true, error: `Safety cooldown ${Math.ceil(waitMs / 1000)}s` }; }
  await waitForDiscordRequestSlot();
  const channel = await client.channels?.fetch?.(session.channelId).catch?.(() => null);
  if (!channel?.messages?.fetch) return { ok: false, error: 'Text channel is not available for this account' };
  const found = await findAnyPlayingButton(channel, session, canContinue);
  const step = found?.step;
  const stepIndex = found?.stepIndex ?? 0;
  if (!found) { const available = session.lastScan?.flatMap((item) => item.labels).filter(Boolean).slice(0, 20) || []; logPlayingEvent('button.waiting', { account: session.account, requested: session.steps.map((item) => item.button), available }); return { ok: false, waiting: true, error: 'Waiting for any configured button', available }; }
  if (!canContinue()) return { ok: false, stopped: true, error: 'Playing session stopped before click' };
  logPlayingEvent('button.click.started', { account: session.account, requested: step.button, label: found.label, messageId: String(found.message.id), customId: found.customId });
  const click = await dispatchPlayingButton(found.message, found.customId, { account: session.account, requested: step.button, label: found.label, messageId: String(found.message.id), customId: found.customId }, canContinue);
  // A request already accepted by Discord cannot be recalled, but stop must
  // prevent the old run from advancing or issuing any follow-up action.
  if (!canContinue()) return { ok: false, stopped: true, error: 'Playing session stopped while button interaction was in flight' };
  if (click.stopped) return click;
  session.lastActionKey = found.key;
  playingSafety.set(session.account, Date.now() + (click.rateLimited ? 15000 : PLAYING_MIN_INTERACTION_GAP_MS));
  if (!click.ok) return skipPlayingStep(session, step, stepIndex, found, { error: `Button "${step.button}" click failed: ${click.error}` });
  if (click.noResponse) return skipPlayingStep(session, step, stepIndex, found, { error: 'No response from Application' });
  logPlayingEvent('button.click.completed', { account: session.account, requested: step.button, label: found.label, messageId: String(found.message.id), customId: found.customId });
  session.lastActionAt = Date.now(); session.lastMessageId = String(found.message.id);
  logPlayingEvent('button.found', { account: session.account, button: step.button, label: found.label, messageId: String(found.message.id) });
  const phrase = pickPlayingPhrase(step.phrase);
  if (!phrase) {
    session.currentIndex = (stepIndex + 1) % session.steps.length;
    session.lastAction = { button: step.button, phrase: null, skipped: true, at: Date.now() };
    return { ok: true, button: step.button, skipped: true };
  }
  if (!canContinue()) return { ok: false, stopped: true, error: 'Playing session stopped before message' };
  logPlayingEvent('phrase.send.started', { account: session.account, phrase, button: step.button });
  try {
    await waitForDiscordRequestSlot();
    await channel.send(phrase);
  } catch (error) {
    // Sending the optional follow-up phrase must never stop the Playing loop.
    // The button action already happened, so record the failure, advance the
    // scenario, and let the next scheduled run try the next configured button.
    const messageText = error.message || String(error);
    const rateLimited = error.status === 429 || /429|rate.?limit|too many requests/i.test(messageText);
    logPlayingEvent(rateLimited ? 'safety.rate-limited' : 'phrase.send.failed', { account: session.account, phrase, button: step.button, error: messageText });
    if (rateLimited) playingSafety.set(session.account, Date.now() + 15000);
    session.currentIndex = (stepIndex + 1) % session.steps.length;
    session.lastAction = { button: step.button, phrase, phraseSkipped: true, messageFailed: true, rateLimited, error: messageText, at: Date.now() };
    return { ok: true, skipped: true, phraseSkipped: true, messageFailed: true, rateLimited, button: step.button, error: `Message skipped: ${messageText}` };
  }
  logPlayingEvent('phrase.send.completed', { account: session.account, phrase, button: step.button });
  session.currentIndex = (stepIndex + 1) % session.steps.length;
  session.lastAction = { button: step.button, phrase, noResponse: !!click.noResponse, at: Date.now() };
  return { ok: true, button: step.button, phrase, noResponse: !!click.noResponse };
}
// Sessions with a new message to look at while they were still busy.
const playingWakeups = new WeakSet();
// Runs the session after delayMs, or after its start delay. From then on it runs
// once per interval, and sooner when wakePlaying sees a button to press or the
// message of the last button has another one for it.
function schedulePlaying(session, delayMs = null) {
  const run = async () => {
    if (!session.active || !playingSessions.has(session.account)) return;
    if (session.running) { session.timer = setTimeout(run, 250); return; }
    session.timer = null;
    const runToken = Number(session.runToken || 0);
    const startedWith = clients.get(session.account);
    const canContinue = () => session.active && Number(session.runToken || 0) === runToken && clients.get(session.account) === startedWith;
    // While the account is offline every interval fails the same way; the log has it once.
    const knownError = startedWith ? null : session.lastResult?.error;
    session.running = true;
    session.moreButtons = false;
    try { session.status = 'running'; session.lastResult = await withAccountLock(session.account, () => sendPlayingPhrase(session, canContinue)); if (session.lastResult?.stopped || (knownError && session.lastResult?.error === knownError)) return; logPlayingEvent(session.lastResult.skipped ? 'action.skipped' : session.lastResult.ok ? 'action.completed' : session.lastResult.waiting ? 'action.waiting' : 'action.failed', { account: session.account, result: session.lastResult, step: session.steps[session.currentIndex % session.steps.length]?.button }); }
    catch (error) { session.lastResult = { ok: false, error: error.message || String(error) }; logPlayingEvent('action.failed', { account: session.account, result: session.lastResult }); }
    finally { session.running = false; if (session.lastResult?.fatal) { session.active = false; session.status = 'error'; logPlayingEvent('paused', { account: session.account, reason: session.lastResult.error }); } else if (session.lastResult?.waiting) session.status = 'waiting'; schedulePlayingAfterRun(session, runToken); persistPlayingSessions(); }
  };
  clearTimeout(session.timer);
  session.runToken = Number(session.runToken || 0);
  const delay = timerDelay(delayMs === null ? Number(session.startDelayMs || 250) : delayMs);
  if (delayMs !== null) session.startDelayMs = 0;
  session.nextAt = Date.now() + delay;
  session.timer = setTimeout(run, delay);
}
function schedulePlayingAfterRun(session, runToken) {
  const goesOn = session.active && Number(session.runToken || 0) === runToken;
  const cooldownMs = playingCooldownMs(session);
  // A run during the cooldown of the account did nothing. It comes again right after it.
  if (goesOn && session.lastResult?.safety) return schedulePlaying(session, cooldownMs);
  const more = goesOn && session.moreButtons;
  // Each button of a message is pressed once before the first one gets its turn again.
  session.pressedKeys = more ? [...(session.pressedKeys || []), session.lastActionKey] : [];
  if (!goesOn) return undefined;
  const waitMs = more ? Math.min(PLAYING_NEXT_BUTTON_MS, session.intervalMs) : session.intervalMs;
  return schedulePlaying(session, playingWakeups.delete(session) ? cooldownMs : Math.max(waitMs, cooldownMs));
}
function playingCooldownMs(session) { return Math.max(0, (playingSafety.get(session.account) || 0) - Date.now()); }
// Reacts to a new or edited message as soon as Discord sends it, so the interval
// does not have to be short to be quick.
function wakePlaying(account, message) {
  const session = playingSessions.get(playingKey(account));
  // A session still waiting for its own start delay keeps it.
  if (!session?.active || session.startDelayMs > 0) return false;
  if (String(message?.channelId || message?.channel?.id || '') !== String(session.channelId)) return false;
  if (!matchPlayingButtons(message, session).some((button) => isNextPlayingButton(button, session))) return false;
  runPlayingSoon(session);
  return true;
}
function runPlayingSoon(session) {
  if (session.running) playingWakeups.add(session);
  else schedulePlaying(session, playingCooldownMs(session));
}
// Messages from the time without a connection do not come as events.
function checkPlayingAfterConnect(account) {
  const session = playingSessions.get(playingKey(account));
  if (session?.active && !(session.startDelayMs > 0)) runPlayingSoon(session);
}
for (const saved of loadPlayingSessions()) {
  if (saved?.account && saved?.channelId && Array.isArray(saved.steps) && saved.steps.length) {
    // Restore the persisted state exactly. A manually stopped session must stay stopped
    // after a server restart; only an explicit Start/Restart action may activate it again.
    const session = { ...saved, version: PLAYING_SETUP_VERSION, intervalMs: savedPlayingIntervalMs(saved), active: saved.active === true, running: false, timer: null, runToken: Number(saved.runToken || 0) };
    playingSessions.set(playingKey(session.account), session);
    if (session.active) {
      const savedNextAt = Number(session.nextAt);
      const restoreDelay = Number.isFinite(savedNextAt) ? savedNextAt - Date.now() : 250;
      schedulePlaying(session, restoreDelay);
    }
  }
}
/** What went wrong before does not count for a new start. */
function startPlayingSession(session, startDelayMs = 0) {
  Object.assign(session, { active: true, status: 'starting', lastResult: null, startDelayMs, updatedAt: Date.now() });
  schedulePlaying(session);
}
function startAllPlayingSessions(reason = 'discord-start') {
  const results = [];
  for (const session of playingSessions.values()) {
    if (session.active) {
      results.push({ account: session.account, ok: true, alreadyActive: true });
      continue;
    }
    startPlayingSession(session);
    results.push({ account: session.account, ok: true });
  }
  persistPlayingSessions();
  logPlayingEvent('bulk-started', { reason, accounts: results.map((item) => item.account) });
  return { results, started: results.filter((item) => !item.alreadyActive).length, alreadyActive: results.filter((item) => item.alreadyActive).length };
}
async function addPlayingAccounts(sessionAccount, accounts) {
  const source = playingSessions.get(playingKey(sessionAccount));
  if (!source) return { ok: false, error: 'The source Playing session does not exist' };
  const names = cleanAccounts(accounts).filter((account) => account !== source.account);
  if (!names.length) return { ok: false, error: 'Select at least one new account' };
  const results = [];
  for (const account of names) {
    if (playingSessions.has(account)) { results.push({ account, ok: false, error: 'Account already has a Playing session' }); continue; }
    const entry = clients.get(account);
    if (!entry) { results.push({ account, ok: false, error: 'Account is not connected' }); continue; }
    const channel = await entry.client.channels?.fetch?.(source.channelId).catch?.(() => null);
    if (!channel?.messages?.fetch) { results.push({ account, ok: false, error: `Account "${account}" cannot access the selected text room` }); continue; }
    if (clients.get(account) !== entry) { results.push({ account, ok: false, error: identityChangedError(account).message }); continue; }
    if (playingSessions.has(account)) { results.push({ account, ok: false, error: 'Account already has a Playing session' }); continue; }
    // Copy the playbook, not the progress: which buttons were already used
    // belongs to the source account.
    const { scenarioName, guildId, channelId, channelName, steps, intervalMs } = source;
    const session = { version: PLAYING_SETUP_VERSION, account, scenarioName, guildId, channelId, channelName, steps, intervalMs, active: !!source.active, status: source.active ? 'running' : 'saved', runToken: 1, currentIndex: 0, createdAt: Date.now(), updatedAt: Date.now(), timer: null, lastAction: null, lastResult: null };
    playingSessions.set(account, session);
    if (session.active) schedulePlaying(session);
    results.push({ account, ok: true, active: session.active });
  }
  persistPlayingSessions();
  emitLive('playing.accounts_added', { sourceAccount: source.account, results });
  logPlayingEvent('accounts-added', { sourceAccount: source.account, results });
  return { ok: results.some((item) => item.ok), results, added: results.filter((item) => item.ok).length };
}
function stopAllPlayingSessions(reason = 'discord-stop') {
  const accounts = [...playingSessions.keys()];
  const results = accounts.map((account) => ({ account, ok: stopPlayingSession(account, reason) }));
  logPlayingEvent('bulk-stopped', { reason, accounts });
  return { results, stopped: results.filter((item) => item.ok).length };
}
// Without this an ordinary "off" or "disconnect" in a chat is a command as well.
function commandPrefixRequired() {
  return process.env.DISCORD_COMMAND_PREFIX_REQUIRED === 'true' && !!String(process.env.DISCORD_COMMAND_PREFIX || '').trim();
}
function playingCommandText(message) {
  const prefix = String(process.env.DISCORD_COMMAND_PREFIX || '').trim();
  const content = String(message?.content || '').trim();
  const hasPrefix = !!prefix && content.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase());
  if (!hasPrefix && commandPrefixRequired()) return '';
  return (hasPrefix ? content.slice(prefix.length) : content).trim().toLocaleLowerCase();
}
function logPlayingCommand(event, details = {}, level = 'info') {
  const safeDetails = { ...details };
  if (typeof safeDetails.command === 'string') safeDetails.command = redact(safeDetails.command).slice(0, 180);
  const record = { event, at: new Date().toISOString(), ...safeDetails };
  const line = `[discord-command] ${JSON.stringify(record)}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}
const REACTION_HELPERS_TRIED = 2; // the second only when Discord does not allow the first
const HELPED_REACTIONS_PER_MINUTE = 10; // of all accounts together; the page shows every result anyway
const helpedReactionTimes = [];
/**
 * Connected accounts that may react to a message of this channel in place of the account
 * with this client. Read from what the Gateway already told; nothing is asked from Discord.
 */
function reactionHelpers(channelId, client) {
  return [...clients].filter(([, entry]) => {
    if (entry.client === client || requestsArePaused(entry) || entry.noReactionsIn?.has(String(channelId))) return false;
    const channel = entry.client?.channels?.cache?.get?.(String(channelId || ''));
    if (typeof channel?.messages?.react !== 'function') return false;
    // A private conversation has no permissions.
    return typeof channel.permissionsFor !== 'function' || !!channel.permissionsFor(entry.client.user)?.has(['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'ADD_REACTIONS']);
  }).slice(0, REACTION_HELPERS_TRIED);
}
/**
 * Discord refuses the requests of the account that wrote the command, so its reaction
 * cannot be set with its token. Another account of the owner that is in the same
 * channel sets it, so that the result of the command is still seen. Only the result: that
 * is one request for a command, where "⏳" would make three of it.
 */
async function reactWithAnotherAccount(message, emoji, command, messageKey) {
  if (emoji === '⏳') return false;
  const { channelId, id: messageId } = message;
  const unavailable = (reason) => {
    logPlayingCommand('reaction_unavailable', { command, emoji, messageId: messageKey || null, reason: `Discord refuses the token of this account, and ${reason}` }, 'warn');
    return false;
  };
  for (const [name, entry] of reactionHelpers(channelId, message.client)) {
    const { client } = entry;
    while (helpedReactionTimes[0] < Date.now() - 60_000) helpedReactionTimes.shift();
    if (helpedReactionTimes.length >= HELPED_REACTIONS_PER_MINUTE) return unavailable('other accounts reacted often enough in this minute');
    helpedReactionTimes.push(Date.now());
    try {
      await withTimeout(client.channels.cache.get(String(channelId)).messages.react(messageId, emoji), 2500, 'Discord reaction request timed out');
      logPlayingCommand('reaction_added', { command, emoji, messageId: messageKey || null, helper: name });
      const remove = () => client.api.channels(channelId).messages(messageId).reactions(encodeURIComponent(emoji), '@me').delete();
      return { users: { remove } };
    } catch (error) {
      const status = Number(error?.httpStatus || error?.status || 0);
      logPlayingCommand('reaction_failed', { command, emoji, messageId: messageKey || null, helper: name, status: status || null, error: redact(error?.message || error).slice(0, 500) }, 'warn');
      // Not asked again in this channel while it stays connected.
      if (status === 403) (entry.noReactionsIn ||= new Set()).add(String(channelId));
      // Anything else is the same for every account (a limit, an outage, a deleted
      // message), or the reaction may still arrive: a second account would only add to it.
      if (![401, 403].includes(status)) return unavailable('Discord did not take the reaction of another one');
    }
  }
  return unavailable('no other connected account can react here');
}
async function reactToPlayingCommand(message, emoji, command, messageKey) {
  if (typeof message?.react !== 'function') {
    logPlayingCommand('reaction_unavailable', { command, emoji, messageId: messageKey || null, reason: 'message.react is not a function' }, 'warn');
    console.warn(`[playing-command] cannot add ${emoji}: Discord message has no react() method command=${command} message=${messageKey || 'unknown'}`);
    return false;
  }
  const writer = message.client && [...clients.values()].find((entry) => entry.client === message.client);
  if (requestsArePaused(writer)) return reactWithAnotherAccount(message, emoji, command, messageKey);
  const transientCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_SOCKET']);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const reaction = await withTimeout(
        Promise.resolve().then(() => message.react(emoji)),
        2500,
        'Discord reaction request timed out',
      );
      logPlayingCommand('reaction_added', { command, emoji, messageId: messageKey || null, attempt });
      return reaction || true;
    } catch (error) {
      if (error?.message === 'Discord reaction request timed out') error.code = 'REACTION_TIMEOUT';
      const code = String(error?.code || error?.cause?.code || '');
      const status = Number(error?.status || error?.statusCode || error?.httpStatus || 0);
      const retryable = code !== 'REACTION_TIMEOUT' && (transientCodes.has(code) || status === 429 || status >= 500);
      logPlayingCommand('reaction_failed', {
        command, emoji, messageId: messageKey || null, attempt,
        retryable, code: code || null, status: status || null,
        error: redact(error?.message || error).slice(0, 500),
      }, retryable && attempt < 3 ? 'warn' : 'error');
      if (status === 401 && message.client) return reactWithAnotherAccount(message, emoji, command, messageKey);
      if (!retryable || attempt === 3) {
        console.warn(`[playing-command] unable to add ${emoji} command=${command} message=${messageKey || 'unknown'} attempts=${attempt}:`, redact(error?.message || error));
        return false;
      }
      const delay = attempt * 300;
      console.warn(`[playing-command] transient reaction error; retry ${attempt + 1}/3 command=${command}:`, redact(error?.message || error));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return false;
}
const handledPlayingCommands = new Set();
const channelMismatchLogs = new Map();
const ownerMismatchLogs = new Map();
const automationCommandLocks = new Map();
const TIMED_ROOM_LIFECYCLE_LOCK = '__timed-room-lifecycle__';
const MAX_TIMED_ROOM_MS = 24 * 60 * 60 * 1000;
let timedRoomOverride = null;
async function acquireAutomationCommandLock(name) {
  const key = String(name);
  const previous = automationCommandLocks.get(key);
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  automationCommandLocks.set(key, current);
  await previous?.catch(() => {});
  return () => {
    release();
    if (automationCommandLocks.get(key) === current) automationCommandLocks.delete(key);
  };
}
async function acquireAutomationCommandLocks(names) {
  const releases = [];
  for (const name of [...new Set(names.map(String))].sort()) releases.push(await acquireAutomationCommandLock(name));
  return () => { for (const release of releases.reverse()) release(); };
}
/** For starting and ending `time`: it concerns every account, so all of them must be known first. */
async function acquireTimedRoomLocks() {
  await startupRestorePromise?.catch(() => {});
  return acquireAutomationCommandLocks([...clients.keys(), TIMED_ROOM_LIFECYCLE_LOCK]);
}
function rotationTasksForAccount(name) {
  return [...rotations.values()].filter((task) => task.active !== false && (task.accounts || []).includes(name));
}
function timedRoomConflict(accounts, guildId, targetChannelId = null, allowSameRoom = false) {
  const session = timedRoomOverride;
  if (!session) return null;
  const blocked = [...new Set((accounts || []).map(String))].filter((name) => session.accounts.includes(name)
    && (session.finishing || !allowSameRoom || String(guildId || '') !== session.guildId || String(targetChannelId || '') !== session.channelId));
  return blocked.length ? `الأمر time يثبّت ${blocked.join(', ')} في رومه؛ أنهِ time أولًا` : null;
}
function timedRoomSnapshot() {
  if (!timedRoomOverride) return null;
  const { guildId, channelId, accounts, endsAt, finishing } = timedRoomOverride;
  return { guildId, channelId, accounts, endsAt, finishing: finishing === true };
}
function emitTimedRoom() { emitLive('timed-room.updated', { timedRoom: timedRoomSnapshot() }); }
function timedRoomAccountLocked(name) {
  return !!timedRoomOverride && timedRoomOverride.accounts.includes(String(name));
}
async function classifyTimedRoomDeparture(client, { guildId, userId, fromChannelId, toChannelId, eventAt = Date.now() }) {
  const guild = client?.guilds?.cache?.get?.(String(guildId));
  if (!guild?.fetchAuditLogs || !userId) return 'unknown';
  const actionType = toChannelId ? 26 : 27; // MEMBER_MOVE / MEMBER_DISCONNECT
  for (const delayMs of [0, 700, 1400]) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      const logs = await guild.fetchAuditLogs({ type: actionType, limit: 10 });
      const entries = [...(logs?.entries?.values?.() || [])].filter((item) => {
        const createdAt = Number(item.createdTimestamp || item.createdAt?.getTime?.() || 0);
        return createdAt > 0 && Math.abs(createdAt - eventAt) <= (toChannelId ? 8000 : 2500);
      });
      const matching = toChannelId
        ? entries.filter((item) => String(item.targetId || item.target?.id || '') === String(userId)
          && (!item.extra?.channel?.id || String(item.extra.channel.id) === String(toChannelId)))
        : entries.filter((item) => Number(item.extra?.count) === 1);
      if (matching.length !== 1) continue;
      const executorId = String(matching[0].executorId || matching[0].executor?.id || '');
      if (!executorId) continue;
      const configuredOwners = String(process.env.DISCORD_COMMAND_OWNERS || '').split(/[\s,]+/).filter(Boolean);
      return executorId === String(userId) || configuredOwners.includes(executorId) ? 'self' : 'external';
    } catch (error) {
      if (delayMs === 1400) console.warn(`[time-command] audit log unavailable guild=${guildId}: ${redact(error?.message || error)}`);
    }
  }
  return 'unknown';
}
async function handleTimedRoomDeparture(name, entry, guildId, toChannelId, fromChannelId) {
  const session = timedRoomOverride;
  if (!session || session.finishing || !session.accounts.includes(String(name))
      || String(session.guildId) !== String(guildId) || String(toChannelId || '') === String(session.channelId)
      || pendingRoomMoves.has(String(name))) return;
  const key = `${session.startedAt}:${name}:${guildId}`;
  if (timedRoomDepartureChecks.has(key)) return;
  timedRoomDepartureChecks.add(key);
  const eventAt = Date.now();
  try {
    const verdict = await classifyTimedRoomDeparture(entry?.client, {
      guildId, userId: entry?.client?.user?.id, fromChannelId, toChannelId, eventAt,
    });
    if (timedRoomOverride !== session || session.finishing || clients.get(String(name)) !== entry) return;
    if (verdict === 'external') {
      const attemptRejoin = async (attempt = 0) => {
        if (timedRoomOverride !== session || session.finishing || !session.accounts.includes(String(name)) || pendingRoomMoves.has(String(name))) return;
        const actual = readGatewayVoiceState(entry.client, guildId);
        if (String(actual?.channelId || '') === String(session.channelId)) return;
        let result;
        try {
          result = await moveAccount(String(name), String(guildId), session.channelId, { ...normalizeVoiceState(actual || voiceSessions.get(sessionKey(name, guildId)) || {}), keepVoiceFlags: true, operationType: 'time', byHand: true });
        } catch (error) {
          result = { ok: false, error: error?.message || 'Unexpected voice move failure' };
        }
        if (result.ok) return;
        console.warn(`[time-command] external move rejoin failed account=${name} attempt=${attempt + 1} error=${redact(result.error || 'move failed')}`);
        if (attempt < 4 && timedRoomOverride === session) {
          const timer = setTimeout(() => {
            timedRoomRejoinTimers.delete(String(name));
            attemptRejoin(attempt + 1).catch((error) => console.warn('[time-command] rejoin retry failed:', redact(error?.message || error)));
          }, Math.min(15000, 1000 * (2 ** attempt)));
          timer.unref?.();
          timedRoomRejoinTimers.set(String(name), timer);
        }
      };
      await attemptRejoin();
      return;
    }
    console.log(`[time-command] ending override after self-or-ambiguous departure account=${name} verdict=${verdict}`);
    await finishTimedRoomOverride(verdict === 'self' ? 'owner-manual-departure' : 'ambiguous-departure');
  } finally {
    timedRoomDepartureChecks.delete(key);
  }
}
function detachTimedRoomAccount(name) {
  const session = timedRoomOverride;
  if (!session) return false;
  const account = String(name);
  clearTimeout(timedRoomRejoinTimers.get(account));
  timedRoomRejoinTimers.delete(account);
  session.accounts = session.accounts.filter((item) => item !== account);
  session.tasks = session.tasks.filter((item) => item.account !== account);
  delete session.previousRooms[account];
  if (!session.accounts.length) {
    clearTimeout(session.timer);
    timedRoomOverride = null;
  }
  persistAutomationTasks();
  emitTimedRoom();
  return true;
}
const timedRoomDurationError = (durationMs) => (durationMs >= 1000 && durationMs <= MAX_TIMED_ROOM_MS ? null : 'مدة time يجب أن تكون من ثانية إلى 24 ساعة');
function parseTimedRoomCommand(command) {
  const value = String(command || '').trim().replace(/<#(\d{15,25})>/g, '$1');
  if (value.toLowerCase() === 'time off') return { ok: true, off: true };
  const match = value.match(/^time\s+(\d{1,4})(s|m|h)\s+(\d{15,25})$/i);
  if (!match) return { ok: false, error: 'استخدم: time 10m <room-id> أو time off' };
  const unitMs = { s: 1000, m: 60_000, h: 3_600_000 }[match[2].toLowerCase()];
  const durationMs = Number(match[1]) * unitMs;
  const error = timedRoomDurationError(durationMs);
  return error ? { ok: false, error } : { ok: true, durationMs, channelId: match[3] };
}
function resumeTimedRoomTasks(session, name = null) {
  for (const { task, account, wasPaused } of session.tasks) {
    if (!wasPaused && task.active !== false && (name === null || account === name)) setRotationAccountPaused(task, account, false);
  }
}
// Puts an account back where it was before `time`: in its room, or in none.
async function returnFromTimedRoom(session, name) {
  const before = session.previousRooms[name];
  if (before) return withResultRetry(() => moveAccount(name, before.guildId, before.channelId, { keepVoiceFlags: true, operationType: 'time', byHand: true }));
  return currentVoiceRoom(getClient(name)) ? requestVoiceLeave(name, session.guildId) : { name, ok: true };
}
// The same for an account that is offline: it goes there when it is back.
function returnSavedRoomFromTimedRoom(session, name) {
  const before = session.previousRooms[name];
  if (before === undefined) return;
  const flags = normalizeVoiceState(voiceSessions.get(sessionKey(name, session.guildId)) || {});
  removeSessionsForAccount(name);
  if (before) upsertSession(name, before.guildId, before.channelId, flags);
}
async function finishTimedRoomOverride(reason = 'expired') {
  const session = timedRoomOverride;
  if (!session) return { ok: false, error: 'لا يوجد مؤقت time نشط' };
  if (session.finishPromise) return session.finishPromise;
  session.finishing = true;
  clearTimeout(session.timer);
  session.finishPromise = (async () => {
    const failures = [];
    const noteFailure = (result) => { if (!result.ok) failures.push({ name: result.name, error: result.error || 'The account could not return to its earlier room' }); };
    try {
      resumeTimedRoomTasks(session);
      const nextRooms = new Map(); // rotation → accounts that need one of its rooms now
      await mapWithConcurrency([...session.accounts], AUTOMATION_CONCURRENCY, async (name) => {
        const connected = !!getClient(name);
        if (!connected) returnSavedRoomFromTimedRoom(session, name);
        const room = currentVoiceRoom(getClient(name));
        if (room && (room.guildId !== session.guildId || room.channelId !== session.channelId)) {
          // Someone moved it elsewhere meanwhile. It stays there, at most until
          // the next step of its rotation.
          roomsBeforeOff.delete(String(getClient(name).user.id));
          holdRotationsAfterManualMove(name, room.channelId);
          return;
        }
        const before = session.previousRooms[name]; // null: it was in no room; undefined: saved by an older version
        const rotation = rotationTasksForAccount(name).find((task) => !rotationAccountPaused(task, name));
        if (!rotation) {
          if (!connected) noteFailure({ name, ok: false, error: 'Account is not connected' });
          else if (room && before !== undefined) noteFailure(await returnFromTimedRoom(session, name));
          return;
        }
        // A rotation also takes back an account that has no room to return to.
        if (room && before && (await returnFromTimedRoom(session, name)).ok) return;
        nextRooms.set(rotation, [...(nextRooms.get(rotation) || []), name]);
      });
      for (const [rotation, names] of nextRooms) {
        // A rotation that is busy brings these accounts back by itself.
        if (await waitForRotationIdle(rotation)) (await runRotationStep(rotation, names)).forEach(noteFailure);
      }
    } finally {
      for (const name of session.accounts) {
        clearTimeout(timedRoomRejoinTimers.get(String(name)));
        timedRoomRejoinTimers.delete(String(name));
      }
      if (timedRoomOverride === session) timedRoomOverride = null;
      persistAutomationTasks();
      emitTimedRoom();
    }
    console.log(`[time-command] restored timed room override reason=${reason} channel=${session.channelId} failures=${failures.length}`);
    // The timed room is over either way; `skipped` names who could not return.
    return { ok: true, skipped: failures, channelId: session.channelId };
  })();
  emitTimedRoom();
  return session.finishPromise;
}
function scheduleTimedRoomEnd(session) {
  clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    // A later `time` has its own timer; this one must not end it early.
    if (timedRoomOverride !== session) return;
    finishTimedRoomOverride('expired').catch((error) => console.warn('[time-command] restore failed:', redact(error?.message || error)));
  }, Math.max(0, session.endsAt - Date.now()));
  session.timer.unref?.();
}
async function restoreTimedRoomOverride(saved) {
  if (!saved || !Number(saved.endsAt) || !saved.channelId || !saved.guildId) return false;
  const tasks = (Array.isArray(saved.tasks) ? saved.tasks : []).map((item) => {
    const kind = item.kind === 'cycle' ? 'cycle' : 'rotation';
    const task = (kind === 'rotation' ? rotations : stateCycles).get(String(item.taskId || ''));
    return task && (task.accounts || []).includes(String(item.account || ''))
      ? { task, account: String(item.account), kind, wasPaused: !!item.wasPaused } : null;
  }).filter(Boolean);
  const session = {
    guildId: String(saved.guildId), channelId: String(saved.channelId),
    accounts: Array.isArray(saved.accounts) ? saved.accounts.map(String) : [],
    previousRooms: { ...(saved.previousRooms || {}) },
    startedAt: Number(saved.startedAt) || Date.now(), endsAt: Number(saved.endsAt), tasks, timer: null,
  };
  timedRoomOverride = session;
  for (const item of tasks) {
    if (!item.wasPaused && !rotationAccountPaused(item.task, item.account)) setRotationAccountPaused(item.task, item.account, true);
  }
  if (session.endsAt <= Date.now()) {
    await finishTimedRoomOverride('expired-during-restart');
    return true;
  }
  const results = await mapWithConcurrency(session.accounts, AUTOMATION_CONCURRENCY, async (name) => {
    try { return await moveAccount(name, session.guildId, session.channelId, { ...normalizeVoiceState(voiceSessions.get(sessionKey(name, session.guildId)) || {}), keepVoiceFlags: true, operationType: 'time' }); }
    catch (error) { return { name, ok: false, error: error?.message || 'Could not restore timed room after restart' }; }
  });
  const failed = results.filter((item) => !item.ok);
  if (failed.length) console.warn(`[time-command] restart rejoin incomplete accounts=${failed.map((item) => item.name).join(',')}`);
  // An account that was moved by hand meanwhile may already have ended it.
  if (timedRoomOverride !== session || session.finishing) return true;
  scheduleTimedRoomEnd(session);
  console.log(`[time-command] restored persisted override channel=${session.channelId} remainingMs=${Math.max(0, session.endsAt - Date.now())}`);
  return true;
}
function connectedTimedRoomAccounts() {
  return [...clients.entries()]
    .filter(([, entry]) => entry?.client)
    .map(([name]) => String(name));
}
async function startTimedRoomOverride(client, message, parsed) {
  if (!parsed.ok) return parsed;
  if (parsed.off) return finishTimedRoomOverride('manual-off');
  const guildId = String(message.guild?.id || message.channel?.guild?.id || '');
  if (!guildId) return { ok: false, error: 'تعذر تحديد السيرفر من الرسالة' };
  return startTimedRoom(guildId, parsed.channelId, parsed.durationMs);
}
/** Adds this much to a running `time`. No more may be left than a new one could have. */
function extendTimedRoom(durationMs) {
  const session = timedRoomOverride;
  if (!session || session.finishing) return { ok: false, error: 'لا يوجد مؤقت time نشط' };
  const endsAt = session.endsAt + durationMs;
  if (endsAt - Date.now() > MAX_TIMED_ROOM_MS) return { ok: false, error: 'لا يمكن أن يتجاوز المتبقي من time 24 ساعة' };
  session.endsAt = endsAt;
  scheduleTimedRoomEnd(session);
  persistAutomationTasks();
  emitTimedRoom();
  logPlayingCommand('time_extended', { guildId: session.guildId, channelId: session.channelId, durationMs, endsAt });
  return { ok: true, endsAt };
}
/** Gathers every account that can enter this room, and brings all of them back when the time is over. */
async function startTimedRoom(guildId, channelId, durationMs) {
  // Whatever could not be restored at start-up shows below as a skipped account.
  await startupRestorePromise?.catch(() => {});
  if (timedRoomOverride) return { ok: false, error: 'يوجد مؤقت time نشط؛ أنهِه أولًا' };
  // An account that cannot take part is left out and named; it does not stop the others.
  const skipped = [...savedAccountRecords.keys()].filter((name) => !getClient(name)).map((name) => ({ name, error: 'Account is not connected' }));
  const accounts = [];
  const roomMembers = new Set();
  let userLimit = 0;
  for (const name of connectedTimedRoomAccounts()) {
    const target = validateTarget(getClient(name), guildId, channelId, { ignoreCapacity: true });
    if (!target.ok) { skipped.push({ name, error: target.error }); continue; }
    accounts.push(name);
    userLimit = Math.max(userLimit, Number(target.channel.userLimit || 0));
    for (const member of target.channel.members?.values?.() || []) if (member?.id) roomMembers.add(String(member.id));
  }
  logPlayingCommand('time_accounts_selected', { guildId, channelId, accounts, skipped });
  if (!accounts.length) return { ok: false, skipped, error: 'No connected account can enter this room' };
  const newcomers = accounts.filter((name) => !roomMembers.has(String(getClient(name).user?.id || ''))).length;
  if (userLimit > 0 && roomMembers.size + newcomers > userLimit) {
    return { ok: false, skipped, error: `الروم لا يتسع لكل الحسابات: السعة ${userLimit} والمتوقع ${roomMembers.size + newcomers}` };
  }
  // An account has one voice room, so its tasks in other servers pause too: they
  // would take it out of this one.
  const tasks = accounts.flatMap((name) => automationTasksForAccount(name).map((task) => ({
    task, account: name, kind: rotations.get(task.id) === task ? 'rotation' : 'cycle', wasPaused: rotationAccountPaused(task, name),
  })));
  const session = { guildId, channelId, accounts, previousRooms: {}, tasks, startedAt: Date.now(), endsAt: Date.now() + durationMs, timer: null };
  for (const name of accounts) {
    const room = currentVoiceRoom(getClient(name));
    session.previousRooms[name] = room ? { guildId: room.guildId, channelId: room.channelId } : null;
  }
  timedRoomOverride = session;
  persistAutomationTasks();
  for (const { task, account, wasPaused } of tasks) if (!wasPaused) setRotationAccountPaused(task, account, true);
  const moves = await mapWithConcurrency([...accounts], AUTOMATION_CONCURRENCY, async (name) => {
    try { return await withResultRetry(() => moveAccount(name, guildId, channelId, { keepVoiceFlags: true, operationType: 'time', byHand: true })); }
    catch (error) { return { name, ok: false, error: error?.message || 'Voice move failed unexpectedly' }; }
  });
  for (const { name, ok: moved, error } of moves) {
    if (moved) continue;
    // This account goes on as if there had been no `time`.
    skipped.push({ name, error: redact(error || 'Voice move failed') });
    resumeTimedRoomTasks(session, name);
    const back = await returnFromTimedRoom(session, name);
    if (!back.ok) logPlayingCommand('time_account_not_returned', { account: name, error: redact(back.error || '') }, 'warn');
    detachTimedRoomAccount(name);
  }
  if (session.finishing) {
    // Someone moved an account by hand while the others were still entering.
    await session.finishPromise?.catch(() => {});
    return { ok: false, skipped, error: 'The time command ended because an account was moved by hand' };
  }
  if (timedRoomOverride !== session) return { ok: false, skipped, error: 'No account could enter this room' };
  session.startedAt = Date.now();
  session.endsAt = session.startedAt + durationMs;
  scheduleTimedRoomEnd(session);
  persistAutomationTasks();
  emitTimedRoom();
  logPlayingCommand('time_started', { guildId, channelId, durationMs, accounts: session.accounts, skipped });
  return { ok: true, accounts: [...session.accounts], skipped, channelId, endsAt: session.endsAt };
}
function persistedAccountPaused(task, name) {
  return task?.accountPauseState?.[name] === true
    || (Array.isArray(task?.pausedAccounts) && task.pausedAccounts.includes(name))
    || task?.accountStatus?.[name]?.paused === true;
}
function rotationAccountPaused(task, name) {
  return persistedAccountPaused(task, name);
}
function rotationAccountDeadline(task, name) {
  const ownDeadline = Number(task.accountNextAt?.[name]);
  if (Number.isFinite(ownDeadline) && ownDeadline > 0) return ownDeadline;
  const legacyDeadline = Number(task.nextAt);
  return Number.isFinite(legacyDeadline) && legacyDeadline > 0
    ? legacyDeadline
    : Date.now() + Math.max(1000, Number(task.intervalMs) || 60000);
}
function dueRotationAccounts(task, now = Date.now()) {
  return (task.accounts || []).filter((name) => !rotationAccountPaused(task, name) && rotationAccountDeadline(task, name) <= now);
}
function syncRotationTaskNextAt(task) {
  const activeDeadlines = (task.accounts || [])
    .filter((name) => !rotationAccountPaused(task, name))
    .map((name) => rotationAccountDeadline(task, name));
  task.nextAt = activeDeadlines.length ? Math.min(...activeDeadlines) : null;
}
function scheduleRotationTask(task) {
  clearTimeout(task.timer);
  clearInterval(task.timer);
  task.timer = null;
  if (task.active === false || task.running || typeof task.runTick !== 'function') return;
  const activeAccounts = (task.accounts || []).filter((name) => !rotationAccountPaused(task, name));
  if (!activeAccounts.length) {
    task.nextAt = null;
    return;
  }
  syncRotationTaskNextAt(task);
  startTaskTimer(task, timerDelay(task.nextAt - Date.now()));
}
function startTaskTimer(task, delayMs) {
  task.timer = setTimeout(() => {
    Promise.resolve(task.runTick()).catch((error) => logMediaEvent('error', 'automation.step_failed', { taskId: task.id, error: error?.message || String(error) }));
  }, delayMs);
  task.timer.unref?.();
}
// ---------------------------------------------------------------------------
// Automation tasks. The `rot` command, the dashboard and the restore after a
// restart all build and run tasks through these functions, so a task behaves
// the same no matter where it was started.
// ---------------------------------------------------------------------------
function taskGuildName(accounts, guildId, fallback) {
  for (const name of accounts) {
    const guildName = getClient(name)?.guilds?.cache?.get?.(String(guildId))?.name;
    if (guildName) return String(guildName);
  }
  return String(fallback || guildId);
}
function createTask(type, { accounts, guildId, guildName, intervalMs, ...details }) {
  const startedAt = Date.now();
  return {
    id: crypto.randomUUID(), type, accounts: [...accounts], guildId: String(guildId), guildName: taskGuildName(accounts, guildId, guildName),
    intervalMs, currentIdx: 0, startedAt, nextAt: startedAt + intervalMs, runToken: 0,
    accountStatus: {}, manualHolds: {}, pausedAccounts: [], accountPauseState: Object.fromEntries(accounts.map((name) => [name, false])),
    lastResults: [], active: true, initializing: true, running: true, ...details,
  };
}
function createRotationTask({ channels, randomOrder = false, ...options }) {
  const task = createTask('rotation', { ...options, channels: [...channels], randomOrder: randomOrder === true, accountTargets: {}, pausedRemainingMs: {} });
  task.accountNextAt = Object.fromEntries(task.accounts.map((name) => [name, task.nextAt]));
  return task;
}
function createStateCycleTask({ states, randomOrder = true, ...options }) {
  return createTask('cycle', { ...options, states, randomOrder: randomOrder !== false, accountStateIdx: {}, accountPendingStateIdx: {}, stateHistory: {} });
}
// beforeStep(name, isStillValid) may delay a scheduled step or, by resolving to
// false, skip it. It never runs before the first step of a task.
function attachRotationRunner(task, { beforeStep = null } = {}) {
  task.scheduleNext = () => scheduleRotationTask(task);
  task.runTick = async () => {
    if (task.active === false || task.running || task.addingAccounts) return;
    const dueAccounts = dueRotationAccounts(task);
    if (!dueAccounts.length) { scheduleRotationTask(task); return; }
    task.currentIdx = (Number(task.currentIdx || 0) + 1) % task.channels.length;
    await runRotationStep(task, dueAccounts, { beforeStep });
  };
}
async function runRotationStep(task, accounts, { beforeStep = null, event = 'task.completed', byHand = false } = {}) {
  const runToken = Number(task.runToken || 0);
  const isCurrent = () => task.active !== false && Number(task.runToken || 0) === runToken;
  const canMove = (name) => isCurrent() && (task.accounts || []).includes(name) && !rotationAccountPaused(task, name);
  const skipped = (name) => ({ name, ok: true, skipped: true, paused: rotationAccountPaused(task, name) });
  task.running = true;
  let results = [];
  try {
    const randomTargets = task.randomOrder
      ? randomRotationTargets(accounts, task.channels, (name) => voiceSessions.get(sessionKey(name, task.guildId))?.channelId)
      : null;
    results = await mapWithConcurrency(accounts, AUTOMATION_CONCURRENCY, async (name, index) => {
      let result = skipped(name);
      try {
        if (canMove(name) && (!beforeStep || await beforeStep(name, () => canMove(name)))) {
          result = await moveRotationAccount(name, task, rotationPreferredChannel(name, task, index, randomTargets?.get(name)), { runToken, byHand });
        }
      } catch (error) { result = { name, ok: false, error: error?.message || String(error) }; }
      if (!canMove(name)) return skipped(name);
      // Always give a finished account a new deadline; an old one would make the
      // scheduler run again at once.
      task.accountNextAt = { ...(task.accountNextAt || {}), [name]: Date.now() + task.intervalMs };
      return result.skipped ? result : recordTaskResult(task, result);
    });
  } finally {
    task.running = false;
    task.initializing = false;
    if (isCurrent()) {
      syncRotationTaskNextAt(task);
      persistAutomationTasks();
      emitLive(event, { id: task.id, taskType: 'rotation', nextAt: task.nextAt, currentIdx: task.currentIdx, results });
      task.scheduleNext?.();
    }
  }
  return results;
}
function attachStateCycleRunner(task, { beforeStep = null } = {}) {
  task.scheduleNext = () => {
    clearTimeout(task.timer);
    task.timer = null;
    if (task.active !== false) startTaskTimer(task, timerDelay(Number(task.nextAt) - Date.now(), 1000));
  };
  task.runTick = async () => {
    if (task.active === false) return;
    if (task.running || task.addingAccounts || Number(task.nextAt) > Date.now()) { task.scheduleNext(); return; }
    await runStateCycleStep(task, { beforeStep });
  };
}
async function runStateCycleStep(task, { beforeStep = null, worker = advanceStateCycleAccount, event = 'task.completed', byHand = false } = {}) {
  const runToken = Number(task.runToken || 0);
  const isCurrent = () => task.active !== false && Number(task.runToken || 0) === runToken;
  const canApply = (name) => isCurrent() && (task.accounts || []).includes(name) && !rotationAccountPaused(task, name);
  const skipped = (name) => ({ name, ok: true, skipped: true, paused: rotationAccountPaused(task, name) });
  task.running = true;
  let results = [];
  try {
    const accounts = (task.accounts || []).filter((name) => !rotationAccountPaused(task, name));
    results = await mapWithConcurrency(accounts, AUTOMATION_CONCURRENCY, async (name) => {
      let result = skipped(name);
      try {
        if (canApply(name) && (!beforeStep || await beforeStep(name, () => canApply(name)))) {
          if (task.manualHolds) delete task.manualHolds[name];
          result = await worker(task, name, runToken, { byHand });
        }
      } catch (error) { result = { name, ok: false, error: error?.message || String(error) }; }
      if (!canApply(name)) return skipped(name);
      return result.skipped ? result : recordTaskResult(task, result);
    });
  } finally {
    task.running = false;
    task.initializing = false;
    if (isCurrent()) {
      task.nextAt = Date.now() + task.intervalMs;
      persistAutomationTasks();
      emitLive(event, { id: task.id, taskType: 'cycle', nextAt: task.nextAt, currentIdx: task.currentIdx, results });
      task.scheduleNext?.();
    }
  }
  return results;
}
async function advanceStateCycleAccount(task, name, runToken = Number(task.runToken || 0), { byHand = false } = {}) {
  // The state is chosen once: a retry repeats it instead of jumping to another.
  const history = task.stateHistory?.[name] || [];
  // In order, the first step is the first state of the list.
  const index = task.randomOrder === false
    ? (history.length ? history.at(-1) + 1 : 0) % task.states.length
    : nextStateIndex(task.states, history);
  task.accountPendingStateIdx = { ...(task.accountPendingStateIdx || {}), [name]: index };
  const result = await withResultRetry(async () => {
    await waitForRoomMoves(name);
    const allowMedia = byHand ? goAheadOfMediaStart(name) : () => {};
    return withAccountLock(name, () => {
      allowMedia();
      return executeStateForAccount(name, task, task.states[index], runToken);
    });
  });
  // The user's own action ended this start; that is not a failure of the task.
  if (result.cancelled) return { ...result, skipped: true };
  if (result.ok && (task.accounts || []).includes(name)) {
    recordSuccessfulCycleState(task, name, index, true);
    task.currentIdx = index;
  }
  return result;
}
// A state that arrives while the account changes rooms would be refused.
async function waitForRoomMoves(name, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (pendingRoomMoves.has(String(name)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
}
function stopAutomationTask(type, id, reason = 'manual') {
  const collection = type === 'rotation' ? rotations : stateCycles;
  const task = collection.get(String(id || ''));
  if (!task) return false;
  task.active = false;
  task.runToken = Number(task.runToken || 0) + 1;
  if (type === 'cycle') for (const name of task.accounts || []) endMediaStartOfCycle(task, name);
  clearTimeout(task.timer);
  task.timer = null;
  collection.delete(String(id));
  persistAutomationTasks();
  emitLive('task.stopped', { id: String(id), taskType: type, reason });
  return true;
}
// A click in the dashboard wins until the task's own next step. Without this the
// watchdog took it for an account that was kicked and undid it within seconds.
function holdForManualChange(task, name, details = {}) {
  task.manualHolds = { ...(task.manualHolds || {}), [name]: { at: Date.now(), ...details } };
}
// Returns when a rotation will move the account again, or null.
function holdRotationsAfterManualMove(name, channelId = null) {
  let nextAt = null;
  for (const task of rotationTasksForAccount(name)) {
    if (rotationAccountPaused(task, name)) continue;
    holdForManualChange(task, name, { channelId });
    watchdogObservations.delete(watchdogKey('rotation', task.id, name));
    const deadline = rotationAccountDeadline(task, name);
    nextAt = nextAt === null ? deadline : Math.min(nextAt, deadline);
  }
  if (nextAt !== null) persistAutomationTasks();
  return nextAt;
}
function holdStateCyclesAfterManualState(name) {
  let held = false;
  for (const task of stateCycles.values()) {
    if (task.active === false || !(task.accounts || []).includes(name) || rotationAccountPaused(task, name)) continue;
    holdForManualChange(task, name);
    if (task.accountPendingStateIdx) delete task.accountPendingStateIdx[name];
    held = true;
  }
  if (held) persistAutomationTasks();
  return held;
}
function setRotationAccountPaused(task, name, paused) {
  if (!task || task.active === false || !(task.accounts || []).includes(name)) return { ok: false, error: 'No active automation task contains this account' };
  const current = new Set(task.pausedAccounts || []);
  const wasPaused = current.has(name) || task.accountPauseState?.[name] === true;
  const isCycle = task.type === 'cycle' || Array.isArray(task.states);
  if (paused) {
    if (!isCycle && !wasPaused) {
      const remaining = Math.max(1000, rotationAccountDeadline(task, name) - Date.now());
      task.pausedRemainingMs = { ...(task.pausedRemainingMs || {}), [name]: remaining };
    }
    current.add(name);
    const operation = accountOperations.get(operationKey(name));
    if (operation?.kind === (isCycle ? 'cycle' : 'rotation') && String(operation.guildId) === String(task.guildId)) {
      const invalidation = beginAccountOperation(name, task.guildId, 'automation-paused');
      endAccountOperation(invalidation);
      cancelMediaStart(name);
    }
  } else {
    current.delete(name);
    if (!isCycle && wasPaused) {
      const savedRemaining = Number(task.pausedRemainingMs?.[name]);
      const remaining = Number.isFinite(savedRemaining) && savedRemaining > 0
        ? savedRemaining
        : Math.max(1000, Number(task.intervalMs) || 60000);
      task.accountNextAt = { ...(task.accountNextAt || {}), [name]: Date.now() + remaining };
      const pausedRemainingMs = { ...(task.pausedRemainingMs || {}) };
      delete pausedRemainingMs[name];
      task.pausedRemainingMs = pausedRemainingMs;
    }
  }
  task.pausedAccounts = [...current].filter((account) => (task.accounts || []).includes(account));
  task.accountPauseState = Object.fromEntries((task.accounts || []).map((account) => [account, current.has(account)]));
  const previous = task.accountStatus?.[name] || { name, channelId: task.accountTargets?.[name] || null, attemptedChannels: [], retries: 0 };
  // What the last step could not do is over with this.
  const status = { ...previous, name, ok: true, error: null, paused: !!paused, at: Date.now() };
  task.accountStatus = { ...(task.accountStatus || {}), [name]: status };
  if (!isCycle) {
    task.accountNextAt ||= {};
    if (!paused) syncRotationTaskNextAt(task);
    task.scheduleNext?.();
  }
  emitLive('task.account.updated', { id: task.id, taskType: task.type || (task.channels ? 'rotation' : 'cycle'), result: status, nextAt: task.nextAt, currentIdx: task.currentIdx, active: task.active !== false });
  persistAutomationTasks();
  return { ok: true, paused: !!paused, taskId: task.id, account: name };
}
async function resumeRotationAccount(task, name, flags = {}) {
  const staysInRoom = !rotationAccountPaused(task, name) && !!currentVoiceRoom(getClient(name));
  const result = setRotationAccountPaused(task, name, false);
  if (!result.ok || staysInRoom || task.running || task.initializing) return result;
  // Resume immediately by moving to the next room, preserving the established
  // `on` command behavior; subsequent rotations use a fresh full interval.
  task.running = true;
  try {
    const moved = recordTaskResult(task, await moveRotationAccount(name, task, rotationResumeChannel(name, task), { flags, byHand: true }));
    if (!rotationAccountPaused(task, name)) task.accountNextAt[name] = Date.now() + task.intervalMs;
    syncRotationTaskNextAt(task);
    result.move = moved;
  } finally {
    task.running = false;
    task.scheduleNext?.();
    persistAutomationTasks();
  }
  return result;
}
// `off` takes an account out of voice and pauses its automation; `on` brings it
// back to the same room and continues. The room belongs to the Discord user, so
// it survives a rename and a restart, and needs no automation task. It is kept
// until the account is in a room again, whoever brought it there.
function restoreRoomsBeforeOff(records) {
  for (const { userId, guildId, channelId, voiceState } of Array.isArray(records) ? records : []) {
    if (userId && guildId && channelId) roomsBeforeOff.set(String(userId), { guildId: String(guildId), channelId: String(channelId), voiceState: normalizeVoiceState(voiceState) });
  }
}
function automationTasksForAccount(name) {
  return [...rotationTasksForAccount(name), ...[...stateCycles.values()].filter((task) => task.active !== false && (task.accounts || []).includes(name))];
}
function forgetRoomBeforeOff(name, guildId) {
  // `time` only borrows the account, and a queued leave still has to be carried out.
  if (!roomsBeforeOff.size || timedRoomAccountLocked(name) || pendingVoiceLeaves.has(sessionKey(name, guildId))) return;
  if (roomsBeforeOff.delete(String(getClient(name)?.user?.id || ''))) persistAutomationTasks();
}
async function turnAccountOff(name, client) {
  const tasks = automationTasksForAccount(name);
  for (const task of tasks) setRotationAccountPaused(task, name, true);
  const stillOff = await applyHumanStepPause(
    name,
    'offStep',
    500,
    () => tasks.every((task) => task.active === false || rotationAccountPaused(task, name))
  );
  if (!stillOff) return { ok: false, error: 'The automation of this account was resumed before it left its room' };
  const results = await Promise.all(voiceGuildIds(name).map((guildId) => requestVoiceLeave(name, guildId)));
  // A second `off` finds no room; the one from the first stays saved.
  const room = results.find((result) => result.channelId);
  if (room) roomsBeforeOff.set(String(client.user.id), { guildId: String(room.guildId), channelId: String(room.channelId), voiceState: room.voiceState });
  persistAutomationTasks();
  const failed = results.find((result) => !result.ok);
  if (failed) return { ok: false, error: failed.error || 'Discord did not confirm leaving the voice room' };
  // While the Gateway reconnects the leave is queued. The command is accepted.
  return { ok: true, queued: results.some((result) => result.deferred) };
}
async function turnAccountOn(name, client) {
  const rotationTasks = rotationTasksForAccount(name);
  const tasks = automationTasksForAccount(name);
  const paused = tasks.filter((task) => rotationAccountPaused(task, name));
  const userId = String(client.user.id);
  // Older versions saved the room in the state cycle instead.
  const saved = roomsBeforeOff.get(userId) || tasks.map((task) => task.resumeVoiceByAccount?.[name]).find((room) => room?.channelId) || null;
  // An account that was put into a room since `off` stays there.
  const current = currentVoiceRoom(client);
  if (!paused.length && current) { // Nothing of it is off.
    if (roomsBeforeOff.delete(userId)) persistAutomationTasks();
    return { ok: true };
  }
  if (!paused.length && !rotationTasks.length && !saved) return { ok: false, error: 'Nothing to turn on: this account has no paused automation and no room saved by off' };
  if (rotationTasks.length > 1) return { ok: false, error: 'This account is in several room rotations; stop all but one first' };
  if (paused.length && new Set(tasks.map((task) => String(task.guildId))).size > 1) return { ok: false, error: 'The automation tasks of this account are in different servers; stop one of them first' };
  const [rotation] = rotationTasks;
  // An account that was taken out of its rotation's rooms goes back there at once too.
  const resumesRotation = !!rotation && (paused.includes(rotation) || !current);
  if (resumesRotation && !await waitForRotationIdle(rotation)) return { ok: false, error: 'The room rotation did not finish its current move in time; send on again' };
  if (rotation ? resumesRotation : paused.length > 0) {
    const canResume = await applyHumanStepPause(
      name,
      'onStep',
      750,
      () => !timedRoomAccountLocked(name) && (rotation ? [rotation] : tasks).some((task) => task.active !== false)
    );
    if (!canResume) return { ok: false, error: 'The automation of this account changed before it was resumed' };
  }
  // The state cycle continues first, so that entering the room applies its state.
  for (const task of paused) if (task !== rotation) setRotationAccountPaused(task, name, false);
  const flags = { selfMute: !!saved?.voiceState?.selfMute, selfDeaf: !!saved?.voiceState?.selfDeaf };
  const target = current || saved;
  let result = { ok: true };
  if (resumesRotation) {
    const resumed = await resumeRotationAccount(rotation, name, flags);
    result = resumed.move || resumed;
    if (result.ok && (rotation.active === false || rotationAccountPaused(rotation, name))) result = { ok: false, error: 'The automation of this account changed before it was resumed' };
  } else if (target) {
    result = await withResultRetry(() => moveAccount(name, target.guildId, target.channelId, { ...flags, keepVoiceFlags: true, operationType: 'cycle', byHand: true }));
  }
  if (!result.ok) {
    // Do not leave it half resumed: `on` can be sent again.
    for (const task of paused) setRotationAccountPaused(task, name, true);
    return { ok: false, error: result.error || 'The account could not enter its voice room' };
  }
  roomsBeforeOff.delete(userId);
  for (const task of tasks) if (task.resumeVoiceByAccount) delete task.resumeVoiceByAccount[name];
  persistAutomationTasks();
  // A camera or stream chosen by hand comes back too. One that belongs to a
  // state cycle is already restored by the move.
  const mediaKind = saved?.voiceState?.selfStream ? 'go-live' : saved?.voiceState?.selfVideo ? 'camera' : null;
  const room = currentVoiceRoom(client);
  if (mediaKind && !current && room && !activeStateCycleForAccount(name, room.guildId)) {
    scheduleMediaRecovery(name, { guildId: room.guildId, channelId: room.channelId, mediaKind, desiredState: normalizeVoiceState(saved.voiceState) }, 'the account was turned on again');
  }
  return { ok: true };
}
async function waitForRotationIdle(task, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (task && task.active !== false && (task.running || task.initializing)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !!task && task.active !== false && !task.running && !task.initializing;
}
function parseRotationChannelIds(value) {
  const normalized = String(value || '').trim().replace(/<#(\d{15,25})>/g, '$1');
  if (!normalized || /[^\d\s,;\u060c|]+/.test(normalized)) return { ok: false, error: 'اكتب معرفي روم صوتي على الأقل، وافصل بينها بمسافات أو فواصل' };
  const rawIds = normalized.split(/[\s,;\u060c|]+/).filter(Boolean);
  if (rawIds.some((id) => !/^\d{15,25}$/.test(id))) return { ok: false, error: 'أحد معرفات الرومات غير صالح' };
  const ids = [...new Set(rawIds)];
  if (ids.length < 2) return { ok: false, error: 'يلزم معرفا روم صوتي مختلفان على الأقل' };
  return { ok: true, ids };
}
async function startDiscordAccountRotation(client, message, account, rawIds) {
  const parsed = parseRotationChannelIds(rawIds);
  if (!parsed.ok) return parsed;
  const guildId = String(message.guild?.id || message.channel?.guild?.id || '');
  if (!guildId) return { ok: false, error: 'أرسل الأمر داخل السيرفر الذي يحتوي الرومات' };
  const guild = client?.guilds?.cache?.get?.(guildId);
  if (!guild) return { ok: false, error: 'الحساب الذي أرسل الأمر غير موجود في هذا السيرفر' };
  for (const channelId of parsed.ids) {
    // A room that is full now can have a free place at its turn.
    const target = validateTarget(client, guildId, channelId, { ignoreCapacity: true });
    if (!target.ok) return { ok: false, error: `الروم ${channelId}: ${target.error}` };
  }
  const rooms = parsed.ids;
  // Each account owns at most one room task and one state task globally. Remove
  // stale memberships first so command repetition cannot accumulate timers.
  removeAccountFromAutomationTasks(account);
  const rotation = createRotationTask({ accounts: [account], guildId, guildName: guild.name, channels: rooms, intervalMs: 15 * 60 * 1000 });
  const cycle = createStateCycleTask({
    accounts: [account], guildId, guildName: guild.name, intervalMs: 10 * 60 * 1000,
    states: [
      { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false },
      { selfMute: true, selfDeaf: false, selfVideo: false, selfStream: false },
      { selfMute: false, selfDeaf: false, selfVideo: true, selfStream: false },
      { selfMute: false, selfDeaf: false, selfVideo: false, selfStream: true },
    ],
  });
  attachRotationRunner(rotation, { beforeStep: (name, isStillValid) => applyHumanStepPause(name, 'rotStep', 1100, isStillValid) });
  attachStateCycleRunner(cycle, { beforeStep: (name, isStillValid) => applyHumanStepPause(name, 'rotStep', 950, isStillValid) });
  const isRotationCurrent = () => rotations.get(rotation.id) === rotation;
  const isCycleCurrent = () => stateCycles.get(cycle.id) === cycle;
  const abandonIfSuperseded = () => {
    // A UI task replaces only its own type. Continue initializing the still-live
    // half of a rot pair; abort only when neither task remains current.
    if (isRotationCurrent() || isCycleCurrent()) return false;
    removeAccountFromAutomationTasks(account, ['rotation', 'cycle'], [rotation.id, cycle.id]);
    return true;
  };
  rotations.set(rotation.id, rotation);
  persistAutomationTasks();
  emitLive('task.started', { id: rotation.id, taskType: 'rotation', accounts: [account], guildId, channels: rooms });
  try {
    const canProceedFirstMove = await applyHumanStepPause(
      account,
      'rotStep',
      1200,
      () => !abandonIfSuperseded() && isRotationCurrent()
    );
    if (!canProceedFirstMove) {
      return { ok: false, error: 'تم استبدال هذه المهمة بأمر rot أحدث' };
    }
    let roomResult = await moveRotationAccount(account, rotation, rotationPreferredChannel(account, rotation, 0), { byHand: true });
    if (abandonIfSuperseded()) return { ok: false, error: 'تم استبدال هذه المهمة بأمر rot أحدث' };
    // If off/on crossed the first move, retry once when the account is now
    // resumed; if it is still paused, preserve the task rather than deleting it.
    if (roomResult.skipped && !rotationAccountPaused(rotation, account)) {
      roomResult = await moveRotationAccount(account, rotation, rotationPreferredChannel(account, rotation, 0), { byHand: true });
      if (abandonIfSuperseded()) return { ok: false, error: 'تم استبدال هذه المهمة بأمر rot أحدث' };
    }
    const roomPaused = rotationAccountPaused(rotation, account);
    if ((!roomResult.ok || roomResult.skipped) && !roomPaused) throw new Error(roomResult.error || 'تعذر دخول أول روم في التدوير');
    if (!roomPaused) {
      const confirmedChannelId = voiceSessions.get(sessionKey(account, guildId))?.channelId;
      if (!roomResult.channelId || String(confirmedChannelId || '') !== String(roomResult.channelId)) {
        throw new Error('لم يتم تأكيد دخول الحساب إلى أول روم؛ لم تبدأ دورة الحالات');
      }
      logMediaEvent('info', 'automation.discord_rot_room_confirmed', { account, guildId, channelId: roomResult.channelId });
    }
    if (roomPaused) roomResult = { name: account, ok: true, skipped: true, paused: true, channelId: rotation.accountTargets?.[account] || null };
    if (!isCycleCurrent()) {
      const competingCycle = [...stateCycles.values()].some((task) => task.active !== false && (task.accounts || []).includes(account));
      if (!competingCycle) {
        if (roomPaused) {
          cycle.pausedAccounts = [account];
          cycle.accountPauseState = { [account]: true };
        }
        stateCycles.set(cycle.id, cycle);
        persistAutomationTasks();
        emitLive('task.started', { id: cycle.id, taskType: 'cycle', accounts: [account], guildId });
      }
    }
    if (isRotationCurrent()) {
      recordTaskResult(rotation, roomResult);
      rotation.initializing = false;
      rotation.running = false;
      if (!rotationAccountPaused(rotation, account)) rotation.accountNextAt[account] = Date.now() + rotation.intervalMs;
      syncRotationTaskNextAt(rotation);
      rotation.scheduleNext();
      persistAutomationTasks();
      emitLive('task.initialized', { id: rotation.id, taskType: 'rotation', nextAt: rotation.nextAt, results: rotation.lastResults });
    }
    // Entering the room decides the result of rot. The first voice state runs in
    // the background, so a slow camera start cannot turn a joined room into ❌.
    if (isCycleCurrent()) {
      runStateCycleStep(cycle, { event: 'task.initialized' })
        .then((results) => {
          const failed = results.find((item) => !item.ok);
          if (failed) logMediaEvent('warn', 'automation.discord_rot_initial_state_failed', { account, guildId, rotationId: rotation.id, stateCycleId: cycle.id, error: failed.error || 'Initial voice state was not confirmed' });
        })
        .catch((error) => logMediaEvent('warn', 'automation.discord_rot_initial_state_failed', { account, guildId, rotationId: rotation.id, stateCycleId: cycle.id, error: error?.message || String(error) }));
    }
    const roomJoinConfirmed = !roomPaused && roomResult.ok && !!roomResult.channelId
      && String(voiceSessions.get(sessionKey(account, guildId))?.channelId || '') === String(roomResult.channelId);
    const initialSetupOk = isRotationCurrent() && roomJoinConfirmed;
    return { ok: initialSetupOk, error: initialSetupOk ? undefined : 'تعذر تأكيد دخول الحساب وبدء تدوير الرومات', rotationId: isRotationCurrent() ? rotation.id : undefined, stateCycleId: isCycleCurrent() ? cycle.id : undefined, channels: rooms };
  } catch (error) {
    removeAccountFromAutomationTasks(account, ['rotation', 'cycle'], [rotation.id, cycle.id]);
    logMediaEvent('error', 'automation.discord_rot_setup_failed', { account, guildId, error: error.message });
    return { ok: false, error: error.message || 'تعذر إنشاء التدوير' };
  }
}

// Discord only shows ✅ or ❌. The reason is kept here for the dashboard.
const recentCommands = [];
function commandStarted(messageId, command, account = null) {
  const record = { id: crypto.randomUUID(), messageId, at: Date.now(), command: redact(command).slice(0, 180), account, running: true, ok: false, ignored: false, error: null, skipped: [] };
  recentCommands.unshift(record);
  recentCommands.splice(20);
  emitLive('command.started', { record });
  return record;
}
function commandFinished(record, { ok, ignored = false, error = null, skipped = [] }) {
  Object.assign(record, {
    running: false, ok: !!ok, ignored, error: ok || !error ? null : redact(error).slice(0, 500),
    skipped: skipped.slice(0, 50).map((item) => ({ name: item.name, error: redact(item.error || '').slice(0, 300) })),
  });
  emitLive('command.finished', { record });
}
function commandIgnored(messageId, command, account, error) {
  if (!account || recentCommands.some((item) => item.messageId === messageId)) return; // several accounts hear the same message
  commandFinished(commandStarted(messageId, command, account), { ok: false, ignored: true, error });
}
function connectedAccountName(userId) {
  return [...clients.entries()].find(([, entry]) => userId && String(entry?.client?.user?.id || '') === String(userId))?.[0] || null;
}
function commandSettings() {
  const channelId = String(process.env.DISCORD_COMMAND_CHANNEL_ID || '').trim();
  const channel = channelId ? [...clients.values()].map((entry) => entry.client?.channels?.cache?.get?.(channelId)).find(Boolean) : null;
  return {
    prefix: String(process.env.DISCORD_COMMAND_PREFIX || '').trim(), prefixRequired: commandPrefixRequired(),
    channelId, channelName: channel?.name || null,
    owners: String(process.env.DISCORD_COMMAND_OWNERS || '').split(/[\s,]+/).filter(Boolean).length,
  };
}
async function runDiscordCommand(command, { client, message, account }) {
  if (/^time(?:\s|$)/.test(command)) return startTimedRoomOverride(client, message, parseTimedRoomCommand(command));
  if (command === 'start') return startAllPlayingSessions().results.length ? { ok: true } : { ok: false, error: 'No Playing setup is saved yet' };
  if (command === 'stop') { stopAllPlayingSessions(); return { ok: true }; }
  const conflict = timedRoomConflict([account]);
  if (conflict) return { ok: false, error: conflict };
  if (command === 'off') return turnAccountOff(account, client);
  if (command === 'on') return turnAccountOn(account, client);
  return startDiscordAccountRotation(client, message, account, command.replace(/^rot\s*/, ''));
}

async function handlePlayingDiscordCommand(client, message) {
  const command = playingCommandText(message);
  const isRotationCommand = command === 'on' || command === 'off';
  const isRotationSetupCommand = /^rot(?:\s|$)/.test(command);
  const isSelfDisconnectCommand = command === 'disconnect';
  const isTimedRoomCommand = /^time(?:\s|$)/.test(command);
  const isPlayingCommand = command === 'start' || command === 'stop';
  const isSelfAutomationCommand = isRotationCommand || isRotationSetupCommand || isSelfDisconnectCommand;
  const isOwnerCommand = isPlayingCommand || isTimedRoomCommand;
  const isCommandCandidate = isOwnerCommand || isSelfAutomationCommand;
  if (!isCommandCandidate) return false;
  const authorId = String(message.author?.id || '');
  const listenerId = String(client?.user?.id || '');
  const messageKey = String(message.id || '');
  const commandContext = {
    command: redact(command).slice(0, 180),
    authorId: authorId || null,
    listenerId: listenerId || null,
    messageId: messageKey || null,
    channelId: String(message.channel?.id || '') || null,
    guildId: String(message.guild?.id || message.channel?.guild?.id || '') || null,
    ...(isTimedRoomCommand ? {
      targetAccountIds: [...new Set([...clients.values()]
        .map((entry) => String(entry?.client?.user?.id || ''))
        .filter(Boolean))],
    } : {}),
  };
  logPlayingCommand('received', commandContext);
  const configuredChannel = String(process.env.DISCORD_COMMAND_CHANNEL_ID || '').trim();
  if (configuredChannel && String(message.channel?.id || '') !== configuredChannel) {
    logPlayingCommand('ignored', { ...commandContext, reason: 'channel_mismatch', expectedChannelId: configuredChannel }, 'warn');
    commandIgnored(messageKey, command, connectedAccountName(authorId), 'Sent outside the channel set in DISCORD_COMMAND_CHANNEL_ID');
    const mismatchKey = `${String(message.author?.id || 'unknown')}:${String(message.channel?.id || 'unknown')}:${configuredChannel}`;
    const lastLoggedAt = channelMismatchLogs.get(mismatchKey) || 0;
    if (Date.now() - lastLoggedAt >= 60_000) {
      channelMismatchLogs.set(mismatchKey, Date.now());
      if (channelMismatchLogs.size > 1000) channelMismatchLogs.delete(channelMismatchLogs.keys().next().value);
      console.log(`[playing-command] ignored: channel mismatch author=${String(message.author?.id || 'unknown')} channel=${String(message.channel?.id || 'unknown')} expected=${configuredChannel}`);
    }
    return false;
  }
  let rotationAccount = null;
  if (isSelfAutomationCommand) {
    if (!authorId || !listenerId || authorId !== listenerId) {
      logPlayingCommand('ignored', { ...commandContext, reason: 'self_auth_mismatch' }, 'warn');
      console.log(`[playing-command] ignored: rotation command must be sent by its own connected account author=${authorId || 'unknown'} listener=${listenerId || 'unknown'}`);
      return false;
    }
    const matches = [...clients.entries()].filter(([, entry]) => String(entry?.client?.user?.id || '') === authorId);
    if (matches.length !== 1) {
      logPlayingCommand('ignored', { ...commandContext, reason: 'connected_account_not_unique', matches: matches.length }, 'warn');
      console.log(`[playing-command] ignored: unable to resolve unique connected account for self-command author=${authorId} matches=${matches.length}`);
      return false;
    }
    rotationAccount = matches[0][0];
  } else if (isOwnerCommand) {
    const owners = String(process.env.DISCORD_COMMAND_OWNERS || '')
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    // Global Playing commands and timed room overrides require an explicit owner allow-list.
    if (!authorId || !owners.includes(authorId)) {
      logPlayingCommand('ignored', { ...commandContext, reason: 'owner_not_allowlisted', configuredOwnerCount: owners.length }, 'warn');
      commandIgnored(messageKey, command, connectedAccountName(authorId), 'Its Discord ID is not in DISCORD_COMMAND_OWNERS');
      const mismatchKey = `${authorId || 'unknown'}:${command}`;
      const lastLoggedAt = ownerMismatchLogs.get(mismatchKey) || 0;
      if (Date.now() - lastLoggedAt >= 60_000) {
        ownerMismatchLogs.set(mismatchKey, Date.now());
        if (ownerMismatchLogs.size > 1000) ownerMismatchLogs.delete(ownerMismatchLogs.keys().next().value);
        console.log(`[playing-command] ignored: owner mismatch author=${authorId || 'unknown'} configured=${owners.length ? owners.join(',') : 'none'} command=${command}`);
      }
      return false;
    }
  }
  if (messageKey && handledPlayingCommands.has(messageKey)) {
    logPlayingCommand('ignored', { ...commandContext, account: rotationAccount, reason: 'duplicate_message' }, 'warn');
    return false;
  }
  if (messageKey) {
    handledPlayingCommands.add(messageKey);
    if (handledPlayingCommands.size > 1000) handledPlayingCommands.delete(handledPlayingCommands.values().next().value);
  }
  const record = commandStarted(messageKey, command, rotationAccount || connectedAccountName(authorId));
  // Acknowledge before waiting behind another command or UI automation start. A
  // reaction that takes long does not hold the command back.
  const processingReaction = reactToPlayingCommand(message, '⏳', command, messageKey);
  const removeReaction = async (reaction) => {
    if (typeof reaction?.users?.remove !== 'function') return;
    try { await reaction.users.remove(client.user); }
    catch (error) { logPlayingCommand('reaction_remove_failed', { ...commandContext, account: rotationAccount, error: redact(error?.message || error).slice(0, 500) }, 'warn'); }
  };
  const executionStartedAt = Date.now();
  let releaseCommandLock = () => {};
  let result = { ok: false, error: 'The command failed unexpectedly' };
  try {
    if (isTimedRoomCommand) releaseCommandLock = await acquireTimedRoomLocks();
    else if (isSelfAutomationCommand) releaseCommandLock = await acquireAutomationCommandLock(rotationAccount);
    logPlayingCommand('execution_started', { ...commandContext, account: rotationAccount });
    try {
      // The account cannot react any more once it is disconnected.
      result = isSelfDisconnectCommand ? { ok: true } : await runDiscordCommand(command, { client, message, account: rotationAccount });
    } catch (error) {
      result = { ok: false, error: redact(error?.message || error).slice(0, 500) || 'The command failed unexpectedly' };
      logPlayingCommand('execution_error', { ...commandContext, account: rotationAccount, error: result.error }, 'error');
    }
    await removeReaction(await processingReaction);
    let finalReaction = await reactToPlayingCommand(message, result.ok ? '✅' : '❌', command, messageKey);
    if (result.ok && result.skipped?.length) await reactToPlayingCommand(message, '⚠️', command, messageKey);
    if (isSelfDisconnectCommand) {
      try { result = await disconnectAccountFromSelfCommand(rotationAccount, authorId); }
      catch (error) { result = { ok: false, error: redact(error?.message || error).slice(0, 500) }; }
      if (!result.ok) {
        await removeReaction(finalReaction);
        finalReaction = await reactToPlayingCommand(message, '❌', command, messageKey);
      }
    }
    logPlayingCommand('execution_finished', {
      ...commandContext, account: rotationAccount, accepted: !!result.ok,
      finalReactionAdded: !!finalReaction,
      reason: result.ok ? 'completed' : result.error || 'rejected',
      durationMs: Date.now() - executionStartedAt,
    }, result.ok ? 'info' : 'warn');
    return true;
  } finally {
    releaseCommandLock();
    commandFinished(record, result);
  }
}
function cleanChannelIds(channelIds) {
  if (!Array.isArray(channelIds)) return [];
  return [...new Set(channelIds.map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 500);
}
function randomRotationTargets(accounts, channels, currentChannelFor) {
  const remainingAccounts = [...accounts].sort(() => Math.random() - 0.5);
  const usedTargets = new Set();
  const targets = new Map();
  for (const name of remainingAccounts) {
    const current = currentChannelFor(name);
    const available = channels.filter((channel) => channel !== current && !usedTargets.has(channel));
    const fallback = channels.filter((channel) => channel !== current);
    const choices = available.length ? available : fallback.length ? fallback : channels;
    const target = choices[Math.floor(Math.random() * choices.length)];
    targets.set(name, target);
    usedTargets.add(target);
  }
  return targets;
}
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length); let cursor = 0;
  const run = async () => { while (true) { const index = cursor++; if (index >= items.length) return; results[index] = await worker(items[index], index); } };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run));
  return results;
}
function summary(results) {
  const okCount = results.filter((item) => item?.ok === true && !item?.skipped && !item?.pendingGateway).length;
  const skipped = results.filter((item) => item?.skipped === true).length;
  const failed = results.filter((item) => item?.ok !== true && !item?.skipped && !item?.pendingGateway).length;
  const pendingGateway = results.filter((item) => item?.pendingGateway === true).length;
  const retries = results.reduce((total, item) => total + Number(item?.retries || 0), 0);
  return { total: results.length, ok: okCount, skipped, failed, pendingGateway, retries };
}
function retryableError(error) {
  const text = String(error?.error || error?.message || '').toLowerCase();
  // Deferred means "a room move is queued for this account": it runs first once
  // this attempt lets go of the account, so the next attempt can apply.
  if (error?.deferred === true && error?.ok !== true) return true;
  if (isHardMediaFailure(error) || isRateLimitFailure(error) || error?.cooldown === true || error?.blocked === true || /cooling down|retry in\s+\d+\s+seconds/.test(text)) return false;
  return /timeout|timed out|did not confirm|gateway not ready|no active gateway|web.?rtc|media transport|temporar|connection|socket|network|live voice target changed|voice state mismatch|transport failed/.test(text);
}
function retryAfterValueMs(value, unit = 'seconds') {
  if (value === undefined || value === null || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric * (unit === 'milliseconds' ? 1 : 1000));
  const dateMs = Date.parse(String(value));
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : 0;
}
function discordRetryAfterMs(error) {
  const headers = error?.response?.headers || error?.headers;
  const header = headers?.get?.('retry-after')
    ?? headers?.['retry-after']
    ?? Object.entries(headers || {}).find(([key]) => String(key).toLowerCase() === 'retry-after')?.[1];
  const candidates = [
    [error?.retryAfterMs, 'milliseconds'],
    [error?.retry_after_ms, 'milliseconds'],
    [error?.timeout, 'milliseconds'],
    [error?.retryAfter, 'milliseconds'],
    [error?.retry_after, 'seconds'],
    [error?.rawError?.retry_after, 'seconds'],
    [error?.data?.retry_after, 'seconds'],
    [error?.response?.data?.retry_after, 'seconds'],
    [header, 'seconds'],
  ];
  for (const [value, unit] of candidates) {
    const parsed = retryAfterValueMs(value, unit);
    if (parsed > 0) return parsed;
  }
  return 0;
}
function isRateLimitFailure(error) {
  const status = Number(error?.status || error?.statusCode || error?.httpStatus || error?.response?.status || 0);
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  return error?.rateLimited === true || status === 429 || discordRetryAfterMs(error) > 0 || /rate.?limit|too many requests|http.?429|\b429\b/.test(text);
}
function loadNativeWebRtcAddon(load = () => require('@lng2004/node-datachannel')) {
  try { return load(); }
  catch (cause) {
    const error = new Error(`Native WebRTC addon unavailable: ${cause?.message || String(cause)}`);
    error.code = 'WEBRTC_NATIVE_ADDON_UNAVAILABLE';
    error.permanent = true;
    error.cause = cause;
    throw error;
  }
}
const loadNativeStreamerAddon = loadNativeWebRtcAddon;
function isNativeAddonFailure(error) {
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  return error?.code === 'WEBRTC_NATIVE_ADDON_UNAVAILABLE'
    || error?.code === 'STREAMER_NATIVE_ADDON_UNAVAILABLE'
    || /cannot load native addon|native addon unavailable|optionaldependencies|err_dlopen_failed|cannot open shared object file|libzstd\.so/.test(text);
}
function isHardMediaFailure(error) {
  const status = Number(error?.status || error?.statusCode || error?.httpStatus || error?.response?.status || 0);
  const code = Number(error?.code || error?.rawError?.code || 0);
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  return error?.permanent === true
    || isCaptchaChallengeError(error)
    || isInvalidCredentialError(error)
    || status === 401
    || status === 403
    || code === 50001
    || code === 50013
    || isNativeAddonFailure(error)
    || /missing (?:stream )?permission|permission denied|missing access|not authorized|forbidden|invalid channel|selected channel is not a voice channel/.test(text);
}
function failureResultFromError(error) {
  const result = { ok: false, error: error?.error || error?.message || String(error || 'Media transport failed') };
  const status = Number(error?.status || error?.statusCode || error?.httpStatus || error?.response?.status || 0);
  const code = error?.code ?? error?.rawError?.code;
  const retryAfterMs = discordRetryAfterMs(error);
  if (status) result.status = status;
  if (code !== undefined && code !== null) result.code = code;
  if (retryAfterMs > 0) result.retryAfterMs = retryAfterMs;
  if (isRateLimitFailure(error)) result.rateLimited = true;
  if (isHardMediaFailure(error)) result.permanent = true;
  return result;
}
function retryDelayWithJitter(attempt, baseMs = 1000, maxMs = 60_000, random = Math.random) {
  const ceiling = Math.min(maxMs, baseMs * (2 ** Math.max(0, Number(attempt) || 0)));
  return Math.max(1, Math.floor(ceiling * (0.5 + Math.max(0, Math.min(1, Number(random()) || 0)) * 0.5)));
}
function isInvalidCredentialError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = Number(error?.code || 0);
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  return status === 401 || code === 40001 || code === 4004 || /invalid token|token[_ -]invalid|improper token|token is invalid|incorrect login details/.test(text);
}
function discordErrorKind(error) {
  const status = Number(error?.status || error?.statusCode || error?.httpStatus || error?.response?.status || 0);
  const code = Number(error?.code || error?.rawError?.code || error?.closeCode || 0);
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  if (status === 401 || code === 40001 || code === 4004 || /invalid token|token[_ -]invalid|improper token|token is invalid|incorrect login details/.test(text)) return 'invalid-credential';
  if (status === 429 || code === 4008 || /rate.?limit|too many requests|http.?429/.test(text)) return 'rate-limit';
  if (status >= 500 || /timeout|timed out|aborted|fetch failed|econnreset|enotfound|network|socket|gateway/.test(text)) return 'temporary';
  return 'unknown';
}
function isInvalidCredentialClose(event) {
  return Number(event?.code ?? event?.closeCode ?? 0) === 4004;
}
function isCaptchaChallengeError(error) {
  const code = String(error?.code || '').toUpperCase();
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  return code.includes('CAPTCHA_SOLVER_NOT_IMPLEMENTED') || /captcha|human verification required/.test(text);
}
function normalizeDiscordTokenInput(value) {
  let token = String(value ?? '').trim();
  if (token.length >= 2 && ['"', "'", '`'].includes(token[0]) && token.at(-1) === token[0]) {
    token = token.slice(1, -1).trim();
  }
  return token;
}
function connectionTokenKey(value) {
  return normalizeDiscordTokenInput(value).toLocaleLowerCase();
}
function formatDiscordConnectionError(error) {
  if (isInvalidCredentialError(error)) {
    return 'رفض Discord بيانات الاعتماد؛ قد تكون غير صحيحة أو أُبطلت. تحقق من نسخ القيمة كاملة دون علامات اقتباس أو مسافات زائدة، ولا تشاركها.';
  }
  if (isCaptchaChallengeError(error)) {
    return 'يتطلب Discord تحققًا إضافيًا لهذا الحساب. أكمل التحقق من تطبيق أو موقع Discord الرسمي ثم أعد المحاولة إذا كان ذلك مسموحًا.';
  }
  const status = Number(error?.status || error?.statusCode || error?.httpStatus || error?.response?.status || 0);
  const code = Number(error?.code || 0);
  const text = String(error?.error || error?.message || error || '').toLowerCase();
  if (status === 429 || code === 429 || /rate.?limit|too many requests/.test(text)) {
    const retryAfterMs = Number(error?.retryAfterMs || 0);
    const waitHint = retryAfterMs > 0 ? ` انتظر نحو ${Math.ceil(retryAfterMs / 1000)} ثانية.` : ' انتظر قليلًا.';
    return `Discord يحدّ من محاولات التحقق حاليًا.${waitHint} لم يُحذف التوكن.`;
  }
  if (/timeout|timed out|aborted|fetch failed|econnreset|enotfound|network/.test(text)) {
    return 'تعذر الوصول إلى Discord بسبب مهلة أو مشكلة اتصال مؤقتة. لم يُحذف التوكن؛ تحقق من الاتصال ثم أعد المحاولة.';
  }
  const detail = redact(error?.message || String(error || 'Unknown connection error')).slice(0, 400);
  return `تعذر إكمال الاتصال بـ Discord: ${detail}`;
}
async function withResultRetry(worker, maxRetries = 2) {
  let last = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try { last = await worker(attempt); } catch (error) { last = failureResultFromError(error); }
    if (last?.ok === true || !retryableError(last)) return { ...last, attempts: attempt + 1, retries: attempt };
    if (attempt < maxRetries) {
      const isWebRtcFailure = /web.?rtc|media transport/i.test(String(last?.error || ''));
      const retryDelay = retryDelayWithJitter(attempt, isWebRtcFailure ? 1000 : 250, isWebRtcFailure ? 30_000 : 4000);
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }
  return { ...last, attempts: maxRetries + 1, retries: maxRetries };
}
function mediaResetRequired(next = {}, current = {}, activeTransport = false) {
  return activeTransport === true
    || current.selfVideo === true || current.selfStream === true
    || next.selfVideo === true || next.selfStream === true;
}
async function waitForMediaSettle(next, current) {
  if ((next?.selfStream || next?.selfVideo) && current?.channelId) await new Promise((resolve) => setTimeout(resolve, MEDIA_SETTLE_DELAY_MS));
}
async function clearVoiceFlags(client, guildId, channelId, current = {}) {
  // Clearing is an explicit transition barrier, not an optimization based on
  // cached state. Discord may still have a media flag when the local session
  // is stale or when the dedicated streamer owns the most recent transition.
  // Always send the complete zeroed OP4 payload before applying the next mode.
  const reset = {
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
  };
  // Discord may drop one VOICE_STATE_UPDATE while a media transport is being
  // torn down. This reset is idempotent, so retry it before aborting rotation.
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await sendVoiceOpConfirmed(client, guildId, channelId, {
      ...reset,
      // Discord may omit disabled media fields from VOICE_STATE_UPDATE after a
      // STREAM_DELETE. The room and every field it does report must still
      // match; only these already-disabled fields are optional.
      confirmOmittedFalseFlags: ['selfVideo', 'selfStream'],
    }, attempt === 0 ? 6000 : 3000);
    if (last.ok) return last;
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
  }
  return last || { ok: false, error: 'Unable to reset voice state' };
}
function readPersistedSessions() {
  const sessions = new Map();
  for (const file of listDataFiles('voice-sessions.json').reverse()) {
    try {
      const value = JSON.parse(fs.readFileSync(file.fullPath, 'utf8').replace(/^\uFEFF/, '').trim());
      if (!Array.isArray(value)) continue;
      for (const session of value) {
        if (session?.name && session?.guildId && session?.channelId) sessions.set(sessionKey(session.name, session.guildId), session);
      }
    } catch (error) { console.warn(`[voice] saved sessions could not be restored from ${file.name}:`, error.message); }
  }
  return [...sessions.values()];
}
function savedVoiceSessions() {
  return [...voiceSessions.values()].map(({ name, guildId, channelId, selfMute, selfDeaf, selfVideo, selfStream }) => ({
    name, guildId, channelId, selfMute: !!selfMute, selfDeaf: !!selfDeaf, selfVideo: !!selfVideo, selfStream: !!selfStream,
  }));
}
function persistSessions() {
  const temp = `${VOICE_STATE_FILE}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(savedVoiceSessions(), null, 2), { mode: 0o600 });
    fs.renameSync(temp, VOICE_STATE_FILE);
    return true;
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    console.warn('[voice] unable to persist sessions:', error.message);
  }
}
for (const session of readPersistedSessions()) {
  if (session?.name && session?.guildId && session?.channelId) voiceSessions.set(sessionKey(session.name, session.guildId), session);
}

function ensureSyntheticVideo() {
  if (fs.existsSync(SYNTHETIC_VIDEO_FILE)) return SYNTHETIC_VIDEO_FILE;
  try {
    execFileSync(FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=15', '-t', '3600', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', SYNTHETIC_VIDEO_FILE], { stdio: 'ignore' });
    return SYNTHETIC_VIDEO_FILE;
  } catch (error) {
    throw new Error(`Unable to create synthetic stream source: ${error.message}`);
  }
}
// The streaming library listens to every raw Gateway packet of the account and
// never stops, so each start would leave one more listener behind for good.
const streamerReleases = new WeakMap();
function createAccountStreamer(Streamer, client) {
  const known = new Set(client.listeners?.('raw') || []);
  const streamer = new Streamer(client);
  const added = (client.listeners?.('raw') || []).filter((listener) => !known.has(listener));
  streamerReleases.set(streamer, () => { for (const listener of added) client.off?.('raw', listener); });
  return streamer;
}
function closeStreamer(streamer) {
  if (!streamer) return;
  try { streamer.stopStream?.(); } catch {}
  try { streamer.voiceConnection?.stop?.(); } catch {}
  try { streamer._gatewayEmitter?.removeAllListeners?.(); } catch {}
  try { streamer._voiceConnection = undefined; } catch {}
  streamerReleases.get(streamer)?.();
  streamerReleases.delete(streamer);
}
function stopSyntheticStream(name, { leaveVoice = false, silent = false, invalidate = true, preserveRestartState = false, preservePendingRestart = false } = {}) {
  // Replacing an old transport as part of a new start must not invalidate the
  // new start's generation. Previously startSyntheticStreamUnqueued() called
  // this function after capturing its generation, so every camera/Go Live
  // replacement cancelled itself with "Media start cancelled...".
  if (invalidate) {
    mediaRunGenerations.set(name, Number(mediaRunGenerations.get(name) || 0) + 1);
    cancelQueuedGlobalMediaStartsForAccount(name);
  }
  const pendingRestart = pendingMediaRestarts.get(name);
  if (pendingRestart && !preservePendingRestart) {
    clearTimeout(pendingRestart);
    pendingMediaRestarts.delete(name);
  }
  if (!preserveRestartState) mediaRestartAttempts.delete(name);
  const active = syntheticStreams.get(name);
  const trackedStreamer = mediaStreamers.get(name);
  const streamers = [...new Set([active?.streamer, trackedStreamer].filter(Boolean))];
  // silent: the account is leaving this room or has already left it. Everything
  // the streamer would send still names the old room and would pull it back.
  if (silent) for (const streamer of streamers) { try { streamer.sendOpcode = () => {}; } catch {} }
  if (active) {
    attachVoiceTransportErrorHandler(active.streamConnection, { account: name, transport: 'stream', guildId: active.guildId, channelId: active.channelId });
    attachVoiceTransportErrorHandler(active.connection, { account: name, transport: 'voice', guildId: active.guildId, channelId: active.channelId });
    attachVoiceTransportErrorHandler(active.streamer?.voiceConnection, { account: name, transport: 'streamer-voice', guildId: active.guildId, channelId: active.channelId });
    attachVoiceTransportErrorHandler(active.streamer?.voiceConnection?.streamConnection, { account: name, transport: 'stream', guildId: active.guildId, channelId: active.channelId });
    guardVoiceWebSocketTeardown(active.streamConnection, { account: name, transport: 'stream', guildId: active.guildId, channelId: active.channelId });
    guardVoiceWebSocketTeardown(active.connection, { account: name, transport: 'voice', guildId: active.guildId, channelId: active.channelId });
    guardVoiceWebSocketTeardown(active.streamer?.voiceConnection, { account: name, transport: 'streamer-voice', guildId: active.guildId, channelId: active.channelId });
    guardVoiceWebSocketTeardown(active.streamer?.voiceConnection?.streamConnection, { account: name, transport: 'stream', guildId: active.guildId, channelId: active.channelId });
    active.picture?.stop();
    // During a room move, do not send STREAM_DELETE/OP4 from the dedicated
    // transport. The primary voice connection is about to send the canonical
    // state and any extra gateway signal can suppress VOICE_SERVER_UPDATE.
    if (silent) {
      try { active.streamer?.voiceConnection?.streamConnection?.stop?.(); } catch {}
    } else {
      try { active.streamer?.stopStream?.(); } catch {}
      try { active.streamer?.signalVideo?.(false); } catch {}
    }
    try { active.dispatcher?.destroy?.(); } catch {}
    try { active.streamConnection?.disconnect?.(); } catch {}
    if (active.connection?.streamConnection === active.streamConnection) {
      try { active.connection.streamConnection = null; } catch {}
    }
  }
  syntheticStreams.delete(name);
  for (const streamer of streamers) {
    attachVoiceTransportErrorHandler(streamer.voiceConnection, { account: name, transport: 'streamer-voice' });
    attachVoiceTransportErrorHandler(streamer.voiceConnection?.streamConnection, { account: name, transport: 'stream' });
    guardVoiceWebSocketTeardown(streamer.voiceConnection, { account: name, transport: 'streamer-voice' });
    guardVoiceWebSocketTeardown(streamer.voiceConnection?.streamConnection, { account: name, transport: 'stream' });
    closeStreamer(streamer);
  }
  const streamer = trackedStreamer;
  if (leaveVoice) {
    try { streamer?.leaveVoice?.(); } catch {}
  }
  // Every media run gets a fresh Streamer. Releasing the reference here is
  // safe; leaving the primary voice room remains an explicit operation.
  mediaStreamers.delete(name);
  mediaDesired.delete(name);
}
/**
 * Starts the wanted camera or Go Live again after a while. Each further try waits
 * longer, until one has run for MEDIA_STEADY_AFTER_MS or the user asks for another state.
 */
function scheduleMediaRecovery(name, target, reason) {
  if (!target || pendingMediaRestarts.has(name)) return;
  const failureState = primaryMediaFailureForTarget(name, target.guildId, target.channelId, target.mediaKind);
  if (failureState?.blockedReason) {
    logMediaEvent('warn', 'media.restart_suppressed', { account: name, guildId: target.guildId, channelId: target.channelId, mediaKind: target.mediaKind, reason: failureState.blockedReason });
    return;
  }
  const scheduledGeneration = Number(mediaRunGenerations.get(name) || 0);
  const attempts = Number(mediaRestartAttempts.get(name) || 0) + 1;
  mediaRestartAttempts.set(name, attempts);
  const cooldownMs = primaryMediaRetryAfterMs(name, target.guildId, target.channelId, target.mediaKind);
  const backoffMs = retryDelayWithJitter(Math.min(attempts - 1, 8), 1000, MEDIA_FAILURE_COOLDOWN_MAX_MS);
  const delayMs = Math.max(cooldownMs, backoffMs);
  logMediaEvent('warn', 'media.restart_scheduled', { account: name, guildId: target.guildId, channelId: target.channelId, mediaKind: target.mediaKind, reason, attempts, delayMs });
  const startAfter = (delay) => {
    const timer = setTimeout(() => restart().catch((error) => {
      // Timers do not have a caller to await them. Contain any unforeseen
      // failure so a retry never becomes a process-level crash.
      logMediaEvent('error', 'media.restart_failed', { account: name, guildId: target.guildId, channelId: target.channelId, error: error?.message || String(error) });
    }), delay);
    timer.unref?.();
    timer.mediaKind = target.mediaKind;
    pendingMediaRestarts.set(name, timer);
  };
  const restart = async () => {
    const shardStatus = getGatewayShard(getClient(name))?.status;
    if (shardStatus !== undefined && shardStatus !== 0) { startAfter(MEDIA_GATEWAY_WAIT_MS); return; }
    pendingMediaRestarts.delete(name);
    await withAccountLock(name, async () => {
      if (scheduledGeneration !== Number(mediaRunGenerations.get(name) || 0)) return;
      const current = voiceSessions.get(sessionKey(name, target.guildId));
      const client = getClient(name);
      const observed = client ? confirmedVoiceState(client, target.guildId) : null;
      const liveCycle = [...stateCycles.values()].find((task) => task.active && task.guildId === target.guildId && task.accounts?.includes(name) && !task.manualHolds?.[name]);
      const requestedState = target.desiredState || {};
      const requestedKind = requestedState.selfStream === true ? 'go-live' : requestedState.selfVideo === true ? 'camera' : null;
      // Failed states are not committed to cycle history, so use the request
      // that scheduled this retry instead of a previous successful step.
      const expected = requestedKind === target.mediaKind
        ? requestedState
        : liveCycle ? stateCycleStateForAccount(liveCycle, name) : { ...(current || {}), ...(observed || {}) };
      const expectedKind = expected?.selfStream === true ? 'go-live' : expected?.selfVideo === true ? 'camera' : null;
      // Somebody took the account out of the room, or another state is wanted by now.
      if (!current || String(current.channelId) !== String(target.channelId) || String(observed ? observed.channelId : current.channelId) !== String(target.channelId) || expectedKind !== target.mediaKind) {
        logMediaEvent('info', 'media.restart_dropped', { account: name, guildId: target.guildId, channelId: target.channelId, mediaKind: target.mediaKind });
        return;
      }
      // A cycle or room move may still own the account. Defer, do not discard,
      // a valid retry; the account lock serializes the eventual attempt.
      if (liveCycle?.running || pendingRoomMoves.has(name) || accountOperations.has(operationKey(name, target.guildId))) {
        scheduleMediaRecovery(name, target, reason);
        return;
      }
      if (mediaTransportReadyForTarget(name, target.guildId, target.channelId, target.mediaKind)) return;
      const requested = { ...current, ...(observed || {}), ...(target.desiredState || {}), ...expected };
      mediaDesired.set(name, { guildId: target.guildId, channelId: target.channelId, mediaKind: target.mediaKind });
      const result = await startSyntheticStream(name, target.guildId, target.mediaKind, requested);
      // Ended by a room move. If that leaves the account in this room, the media is still wanted.
      if (result.cancelled && pendingRoomMoves.has(name)) scheduleMediaRecovery(name, target, reason);
      if (result.ok) {
        const restored = voiceSessions.get(sessionKey(name, target.guildId));
        if (restored) Object.assign(restored, { selfVideo: target.mediaKind === 'camera', selfStream: target.mediaKind === 'go-live', updatedAt: Date.now() });
        persistSessions();
        if (liveCycle?.active) {
          const normalizedRequest = normalizeExclusiveVoiceState(requestedState);
          const recoveredIndex = liveCycle.states?.findIndex((state) => sameVoiceState(state, normalizedRequest)) ?? -1;
          if (recoveredIndex >= 0) {
            recordSuccessfulCycleState(liveCycle, name, recoveredIndex, true);
            recordTaskResult(liveCycle, { name, ok: true, verifiedActive: true, recovered: true });
            persistAutomationTasks();
          }
        }
      }
    });
  };
  startAfter(delayMs);
}
function scheduleMediaRestart(name, active, reason, error = reason) {
  if (!active || active.restarting || pendingMediaRestarts.has(name)) return;
  active.restarting = true;
  const { guildId, channelId, mediaKind, liveSince } = active;
  // One that was cut off starts again soon. The usual pause after a failed start
  // is for one that never worked, or that Discord does not want now.
  if (!liveSince || isHardMediaFailure(error) || isRateLimitFailure(error)) recordPrimaryMediaFailure(name, guildId, channelId, mediaKind, error || reason || 'Media transport ended unexpectedly');
  else if (Date.now() - liveSince >= MEDIA_STEADY_AFTER_MS) mediaRestartAttempts.delete(name);
  scheduleMediaRecovery(name, {
    guildId, channelId, mediaKind,
    desiredState: { ...voiceSessions.get(sessionKey(name, guildId)), ...mediaFlags(mediaKind) },
  }, reason);
  if (mediaKind === 'camera') turnCameraIconOff(name, guildId, channelId);
  active.restarting = false;
}
// A camera icon without a picture goes off until the camera works again. When
// somebody takes the account out of its room, its media can end before Discord
// tells the rest, and this request would bring it back. So it waits for a moment.
function turnCameraIconOff(name, guildId, channelId) {
  setTimeout(() => withAccountLock(name, async () => {
    const client = getClient(name);
    const state = client && readGatewayVoiceState(client, guildId);
    if (!state?.selfVideo || String(state.channelId) !== String(channelId) || syntheticStreams.has(name) || mediaStartQueues.has(name)) return;
    await enterVoiceRoom(client, guildId, channelId, { selfMute: state.selfMute, selfDeaf: false }, 3000);
  }).catch((error) => console.warn('[media] unable to turn a camera icon off:', redact(error?.message || error))), 1500).unref?.();
}
function cleanupPrimaryStreamAttempt(connection, streamConnection = connection?.streamConnection) {
  if (!streamConnection) return false;
  // createStreamConnection() creates and stores this object synchronously,
  // before its WebRTC promise settles. If that promise times out, leaving it
  // cached makes the next start reuse a half-open transport and can cause
  // repeated STREAM_SERVER_UPDATE/voice-socket failures.
  attachVoiceTransportErrorHandler(streamConnection, { transport: 'primary-stream', channelId: voiceConnectionChannelId(streamConnection) });
  guardVoiceWebSocketTeardown(streamConnection, { transport: 'primary-stream', channelId: voiceConnectionChannelId(streamConnection) });
  try { streamConnection.disconnect?.(); } catch {}
  if (connection?.streamConnection === streamConnection) {
    try { connection.streamConnection = null; } catch {}
  }
  return true;
}
function compactPrimaryVoiceClosingListeners(connection) {
  if (!connection || typeof connection.listenerCount !== 'function' || typeof connection.removeAllListeners !== 'function') return false;
  // discord.js-selfbot-v13 creates a WebSocket and UDP object on reconnect,
  // and each object adds a `closing` listener without removing its predecessor.
  // Once this reaches 11 Node emits MaxListenersExceededWarning and retains
  // dead transports. Rebuild the small, current cleanup set instead.
  // This connection owns several short-lived transport objects; listener
  // count is managed explicitly here so Node's generic warning cannot turn a
  // reconnect storm into process noise while the stale listeners are removed.
  connection.setMaxListeners?.(0);
  if (connection.listenerCount('closing') <= 3) return false;
  connection.removeAllListeners('closing');
  connection.on?.('closing', () => connection.player?.destroy?.());
  connection.on?.('closing', () => connection.sockets?.ws?.shutdown?.());
  connection.on?.('closing', () => connection.sockets?.udp?.shutdown?.());
  logMediaEvent('warn', 'media.primary_listener_cleanup', {
    channelId: voiceConnectionChannelId(connection),
    listeners: connection.listenerCount('closing'),
  });
  return true;
}
function hardenVoiceConnection(connection) {
  if (!connection || typeof connection !== 'object') return false;
  connection.setMaxListeners?.(0);
  attachVoiceTransportErrorHandler(connection, { transport: 'voice', channelId: voiceConnectionChannelId(connection) });
  return compactPrimaryVoiceClosingListeners(connection);
}
function attachVoiceTransportErrorHandler(connection, details = {}) {
  if (!connection || typeof connection.on !== 'function' || voiceTransportErrorHandlers.has(connection)) return false;
  voiceTransportErrorHandlers.add(connection);
  connection.on('error', (error) => {
    const cause = error?.error || error?.cause || error;
    const message = String(cause?.message || error?.message || cause || 'Unknown voice transport error');
    const expectedCloseRace = /websocket was closed before the connection was established/i.test(message);
    logVoiceTransportError(expectedCloseRace ? 'warn' : 'error', 'voice.transport_error_captured', {
      ...details,
      error: message.slice(0, 500),
      expectedCloseRace,
    });
  });
  return true;
}
function logVoiceTransportError(level, event, details) {
  const key = JSON.stringify([details.account || '', details.transport || '', details.error || '']);
  const now = Date.now();
  const previous = voiceTransportErrorLogState.get(key);
  if (previous && now - previous.lastLoggedAt < 30_000) {
    previous.suppressed += 1;
    previous.lastSeenAt = now;
    return false;
  }
  const suppressedCount = previous?.suppressed || 0;
  voiceTransportErrorLogState.set(key, { lastLoggedAt: now, lastSeenAt: now, suppressed: 0 });
  if (voiceTransportErrorLogState.size > 500) {
    for (const [oldKey, state] of voiceTransportErrorLogState) {
      if (now - state.lastSeenAt > 60_000 || voiceTransportErrorLogState.size > 750) voiceTransportErrorLogState.delete(oldKey);
    }
  }
  logMediaEvent(level, event, { ...details, ...(suppressedCount ? { suppressedCount } : {}) });
  return true;
}
function guardVoiceWebSocketTeardown(connection, details = {}) {
  const voiceWebSocket = connection?.sockets?.ws;
  const socket = voiceWebSocket?.ws;
  const originalOnError = socket?.onerror;
  if (!voiceWebSocket || !socket || typeof originalOnError !== 'function' || guardedVoiceWebSockets.has(socket)) return false;
  try {
    socket.onerror = function onClosingVoiceWebSocketError(error) {
      if (!voiceWebSocket.dead) return originalOnError.call(this, error);
      const cause = error?.error || error?.cause || error;
      const message = String(cause?.message || error?.message || cause || 'Voice WebSocket failed while closing');
      const expectedCloseRace = /websocket was closed before the connection was established/i.test(message);
      // VoiceConnection.cleanup() removes the library's forwarding error
      // listener before a CONNECTING socket finishes closing. Capture that
      // late event here so EventEmitter cannot crash the whole process.
      logVoiceTransportError('warn', 'voice.transport_teardown_error_captured', {
        ...details,
        error: message.slice(0, 500),
        expectedCloseRace,
      });
    };
    guardedVoiceWebSockets.add(socket);
    return true;
  } catch {
    return false;
  }
}
function installVoiceWebSocketTeardownGuard() {
  try {
    const VoiceWebSocket = require('@lng2004/discord.js-selfbot-v13/src/client/voice/networking/VoiceWebSocket');
    const prototype = VoiceWebSocket?.prototype;
    if (!prototype || typeof prototype.onError !== 'function' || prototype.__voiceStudioTeardownGuard) return false;
    const originalOnError = prototype.onError;
    Object.defineProperty(prototype, '__voiceStudioTeardownGuard', { value: true });
    prototype.onError = function onVoiceWebSocketError(error) {
      const cause = error?.error || error?.cause || error;
      const message = String(cause?.message || error?.message || cause || 'Unknown voice WebSocket error');
      if (this.dead && /websocket was closed before the connection was established/i.test(message)) {
        logVoiceTransportError('warn', 'voice.transport_teardown_error_captured', {
          transport: 'voice-websocket',
          channelId: voiceConnectionChannelId(this.connection),
          error: message.slice(0, 500),
          expectedCloseRace: true,
        });
        return;
      }
      return originalOnError.call(this, error);
    };
    return true;
  } catch (error) {
    console.warn('[voice] unable to install VoiceWebSocket teardown guard:', error.message);
    return false;
  }
}
installVoiceWebSocketTeardownGuard();
function persistPrimaryMediaFailures() {
  const entries = [...primaryMediaFailures.entries()].map(([name, state]) => [String(name), {
    guildId: String(state.guildId),
    channelId: String(state.channelId),
    mediaKind: state.mediaKind,
    attempts: Number(state.attempts) || 1,
    retryAt: Number(state.retryAt) || 0,
    circuitOpenUntil: Number(state.circuitOpenUntil) || 0,
    blockedReason: state.blockedReason ? redact(state.blockedReason).slice(0, 300) : null,
    lastError: state.lastError ? redact(state.lastError).slice(0, 500) : null,
    updatedAt: Number(state.updatedAt) || Date.now(),
  }]);
  if (!entries.length) {
    try { fs.rmSync(MEDIA_RETRY_STATE_FILE, { force: true }); } catch (error) { console.warn('[media-retry] unable to remove empty state file:', error.message); }
    return;
  }
  const temp = `${MEDIA_RETRY_STATE_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    fs.renameSync(temp, MEDIA_RETRY_STATE_FILE);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    console.warn('[media-retry] unable to persist retry state:', error.message);
  }
}
function loadPrimaryMediaFailures() {
  try {
    const saved = JSON.parse(fs.readFileSync(MEDIA_RETRY_STATE_FILE, 'utf8'));
    const entries = Array.isArray(saved?.entries) ? saved.entries : [];
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [rawName, rawState] = entry;
      const name = String(rawName || '').trim();
      const state = rawState || {};
      if (!name || !state.guildId || !state.channelId || !['camera', 'go-live'].includes(state.mediaKind)) continue;
      const attempts = Number(state.attempts);
      if (!Number.isFinite(attempts) || attempts < 1) continue;
      primaryMediaFailures.set(name, {
        guildId: String(state.guildId),
        channelId: String(state.channelId),
        mediaKind: state.mediaKind,
        attempts: Math.floor(attempts),
        retryAt: Math.max(0, Number(state.retryAt) || 0),
        circuitOpenUntil: Math.max(0, Number(state.circuitOpenUntil) || 0),
        blockedReason: state.blockedReason ? redact(state.blockedReason).slice(0, 300) : null,
        lastError: state.lastError ? redact(state.lastError).slice(0, 500) : null,
        updatedAt: Number(state.updatedAt) || Date.now(),
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[media-retry] unable to restore retry state:', error.message);
  }
  return primaryMediaFailures.size;
}
function clearPrimaryMediaFailure(name) {
  const removed = primaryMediaFailures.delete(String(name));
  if (removed) {
    persistPrimaryMediaFailures();
    mediaRestartAttempts.delete(String(name));
  }
  return removed;
}
function primaryMediaFailureForTarget(name, guildId, channelId, mediaKind) {
  const previous = primaryMediaFailures.get(String(name));
  if (!previous) return null;
  if (String(previous.guildId) !== String(guildId) || String(previous.channelId) !== String(channelId) || previous.mediaKind !== mediaKind) {
    // A changed room or media mode is a new target; do not carry its breaker
    // into an unrelated handshake.
    clearPrimaryMediaFailure(name);
    return null;
  }
  return previous;
}
function primaryMediaRetryError(name, guildId, channelId, mediaKind) {
  const previous = primaryMediaFailureForTarget(name, guildId, channelId, mediaKind);
  if (!previous) return null;
  if (previous.blockedReason) return `Automatic media recovery is paused: ${previous.blockedReason}. Correct the issue and issue a manual voice-state operation to retry.`;
  const retryAt = Math.max(Number(previous.retryAt) || 0, Number(previous.circuitOpenUntil) || 0);
  if (retryAt <= Date.now()) return null;
  const seconds = Math.ceil((retryAt - Date.now()) / 1000);
  return previous.circuitOpenUntil > Date.now()
    ? `Media circuit breaker is open after repeated failures; retry in ${seconds} seconds`
    : `Media transport is cooling down after a failed Discord handshake; retry in ${seconds} seconds`;
}
function primaryMediaRetryAfterMs(name, guildId, channelId, mediaKind) {
  const previous = primaryMediaFailureForTarget(name, guildId, channelId, mediaKind);
  if (!previous || previous.blockedReason) return 0;
  return Math.max(0, Math.max(Number(previous.retryAt) || 0, Number(previous.circuitOpenUntil) || 0) - Date.now());
}
function recordPrimaryMediaFailure(name, guildId, channelId, mediaKind, error) {
  const normalized = failureResultFromError(error);
  const previous = primaryMediaFailureForTarget(name, guildId, channelId, mediaKind);
  const attempts = (previous?.attempts || 0) + 1;
  const now = Date.now();
  const permanent = normalized.permanent === true;
  const rateLimited = normalized.rateLimited === true;
  const ceiling = Math.min(MEDIA_FAILURE_COOLDOWN_MAX_MS, MEDIA_FAILURE_COOLDOWN_BASE_MS * (2 ** Math.min(attempts - 1, 12)));
  const delayMs = rateLimited
    ? Math.max(1000, normalized.retryAfterMs || MEDIA_FAILURE_COOLDOWN_BASE_MS)
    : Math.min(MEDIA_FAILURE_COOLDOWN_MAX_MS, Math.round(ceiling * (0.75 + Math.random() * 0.5)));
  const circuitOpenUntil = !permanent && !rateLimited && attempts >= MEDIA_CIRCUIT_FAILURE_THRESHOLD
    ? now + MEDIA_CIRCUIT_OPEN_MS
    : Number(previous?.circuitOpenUntil) > now ? Number(previous.circuitOpenUntil) : 0;
  const blockedReason = permanent
    ? isNativeAddonFailure(error)
      ? 'Streamer native WebRTC addon or libzstd runtime library is unavailable; redeploy with the runtime dependency installed'
      : isCaptchaChallengeError(error)
      ? 'CAPTCHA or additional Discord verification is required'
      : isInvalidCredentialError(error)
        ? 'Discord rejected the account credential'
        : 'Discord reported a permission or access error'
    : null;
  const state = {
    guildId: String(guildId), channelId: String(channelId), mediaKind, attempts,
    retryAt: permanent ? 0 : Math.max(now + delayMs, circuitOpenUntil),
    circuitOpenUntil,
    blockedReason,
    lastError: redact(normalized.error || 'Media transport failed').slice(0, 500),
    updatedAt: now,
  };
  primaryMediaFailures.set(String(name), state);
  persistPrimaryMediaFailures();
  logMediaEvent(permanent ? 'error' : 'warn', blockedReason ? 'media.automatic_recovery_paused' : circuitOpenUntil > now ? 'media.circuit_opened' : 'media.primary_retry_delayed', {
    account: name, guildId, channelId, mediaKind, attempts, delayMs, retryAfterMs: normalized.retryAfterMs || 0,
    circuitOpenUntil: circuitOpenUntil || null, blockedReason, error: state.lastError,
  });
  return state;
}
loadPrimaryMediaFailures();
function withTimeout(promise, timeoutMs, message, options = {}) {
  let timer;
  let timedOut = false;
  let timeoutCleanupSettled = false;
  const runSettledAfterTimeout = () => {
    if (!timedOut || timeoutCleanupSettled) return;
    timeoutCleanupSettled = true;
    try { options.onSettledAfterTimeout?.(); } catch (error) { logMediaEvent('warn', 'timeout.late_cleanup_failed', { error: error?.message || String(error) }); }
  };
  const original = Promise.resolve(promise);
  // Keep observing the original operation after the race rejects. This absorbs
  // late rejections and lets callers clean a transport that appears late.
  original.then(runSettledAfterTimeout, runSettledAfterTimeout).catch(() => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { options.onTimeout?.(); } catch (error) { logMediaEvent('warn', 'timeout.cleanup_failed', { error: error?.message || String(error) }); }
      reject(new Error(message));
    }, Math.max(1, Number(timeoutMs) || 1));
  });
  return Promise.race([original, timeout]).finally(() => {
    clearTimeout(timer);
    runSettledAfterTimeout();
  });
}
async function playPrimaryMediaAndWait(streamConnection, sourceStream, signaling, isCurrent = () => true) {
  const dispatcher = streamConnection.playVideo(sourceStream, { fps: 15, presetH26x: 'superfast', bitrate: 300, inputFFmpegArgs: ['-stream_loop', '-1', '-re'], outputFFmpegArgs: ['-g', '30'] });
  if (!isCurrent()) {
    try { dispatcher?.destroy?.(); } catch {}
    throw new Error('Media start cancelled by a newer account operation');
  }
  await signaling;
  if (!isCurrent()) {
    try { dispatcher?.destroy?.(); } catch {}
    throw new Error('Media start cancelled by a newer account operation');
  }
  return dispatcher;
}
function installVoiceEventFilter(streamer, userId, guildId, channelId) {
  const emitter = streamer?._gatewayEmitter;
  if (!emitter || typeof emitter.emit !== 'function') return false;
  if (emitter.__voiceEventFilterInstalled) {
    Object.assign(emitter.__voiceEventFilterState, { userId: String(userId), guildId: String(guildId), channelId: String(channelId) });
    return true;
  }
  const emit = emitter.emit.bind(emitter);
  const filterState = { userId: String(userId), guildId: String(guildId), channelId: String(channelId) };
  emitter.emit = (type, data, ...args) => {
    const current = emitter.__voiceEventFilterState;
    if (type === 'VOICE_STATE_UPDATE') {
      if (String(data?.user_id) !== current.userId
          || String(data?.guild_id) !== current.guildId
          || (data?.channel_id != null && String(data.channel_id) !== current.channelId)) return false;
    }
    if (type === 'VOICE_SERVER_UPDATE') {
      if (data?.guild_id != null && String(data.guild_id) !== current.guildId) return false;
      if (data?.channel_id != null && String(data.channel_id) !== current.channelId) return false;
    }
    return emit(type, data, ...args);
  };
  emitter.__voiceEventFilterState = filterState;
  emitter.__voiceEventFilterInstalled = true;
  return true;
}
function voiceFailureHints(diagnostics) {
  const hints = [];
  if (diagnostics.gatewayReady !== true) hints.push('gateway-session-not-ready');
  if (diagnostics.rawVoiceState === 0) hints.push('no-matching-voice-state-dispatch');
  if (diagnostics.rawVoiceServer === 0) hints.push('no-matching-voice-server-dispatch');
  if (diagnostics.rawVoiceState > 0 && diagnostics.rawVoiceServer === 0) hints.push('voice-server-update-missing-or-filtered');
  if (diagnostics.rawVoiceServer > 0 && !diagnostics.hasVoiceToken) hints.push('voice-server-dispatch-without-token');
  if (diagnostics.rawVoiceServer > 0 && !diagnostics.voiceEndpoint) hints.push('voice-server-dispatch-without-endpoint');
  if (diagnostics.voiceEventGuildMismatch > 0) hints.push('voice-event-guild-mismatch');
  if (diagnostics.voiceEventChannelMismatch > 0) hints.push('voice-event-channel-mismatch');
  if (diagnostics.targetValidation?.ok === false) hints.push('target-channel-validation-failed');
  if (diagnostics.hasSession && diagnostics.hasVoiceToken && !diagnostics.voiceSocketStarted) hints.push('voice-library-did-not-start-socket');
  if (diagnostics.voiceSocketStarted && !diagnostics.voiceSocketOpen) hints.push('voice-socket-open-failed');
  if (diagnostics.voiceSocketOpen && !diagnostics.webRtcReady) hints.push('webrtc-not-ready');
  return hints;
}
function mediaJoinDiagnostics(client, streamer, guildId, channelId, events = {}) {
  const connection = streamer?.voiceConnection;
  const shards = client?.ws?.shards;
  const shard = shards?.first?.() || shards?.get?.(0);
  const status = connection?.status || {};
  const targetValidation = validateMediaTarget(client, guildId, channelId);
  const diagnostics = {
    gatewayStatus: shard?.status ?? null,
    gatewayReady: shard?.status === undefined ? null : shard.status === 0,
    gatewayShardCount: shards?.size ?? null,
    gatewayShardId: shard?.id ?? 0,
    targetGuildId: String(guildId),
    targetChannelId: String(channelId),
    targetValidation: {
      ok: targetValidation.ok,
      error: targetValidation.error || null,
      guildId: targetValidation.guild?.id ?? String(guildId),
      channelId: targetValidation.channel?.id ?? String(channelId),
      channelType: targetValidation.channel?.type ?? null,
      channelName: targetValidation.channel?.name ?? null,
      userLimit: targetValidation.channel?.userLimit ?? null,
      memberCount: targetValidation.channel?.members?.size ?? null,
    },
    voiceConnectionCreated: !!connection,
    voiceGuildId: connection?.guildId ?? null,
    voiceChannelId: connection?.channelId ?? null,
    hasSession: !!connection?.session_id || status.hasSession === true,
    hasVoiceToken: !!connection?.token || status.hasToken === true,
    voiceSocketStarted: status.started === true,
    voiceSocketOpen: connection?.ws?.readyState === 1,
    webRtcReady: connection?.webRtcConn?.ready === true,
    voiceEndpoint: typeof connection?.endpoint === 'string' ? connection.endpoint.replace(/^.*?:\/\//, '').split('/')[0] : null,
    events,
  };
  diagnostics.rawVoiceState = Number(events.rawVoiceState || 0);
  diagnostics.rawVoiceServer = Number(events.rawVoiceServer || 0);
  diagnostics.voiceEventGuildMismatch = Number(events.voiceEventGuildMismatch || 0);
  diagnostics.voiceEventChannelMismatch = Number(events.voiceEventChannelMismatch || 0);
  diagnostics.failureHints = voiceFailureHints(diagnostics);
  return diagnostics;
}
// The library does not say when Discord refuses something or when it loses a
// connection: the step would only wait until its time is over.
function waitForMediaStep(streamer, step, timeoutMs, message, isCurrent = () => true) {
  let check = null;
  const ended = new Promise((_, reject) => {
    check = setInterval(() => {
      const problem = isCurrent() ? transportProblem(streamer) : new Error('Media start cancelled by a newer account operation');
      if (problem) reject(problem);
    }, 100);
  });
  return withTimeout(Promise.race([step, ended]), timeoutMs, message).finally(() => clearInterval(check));
}
async function joinMediaVoiceWithDiagnostics(client, streamer, guildId, channelId, timeoutMs, context, isCurrent = () => true) {
  const events = { voiceState: 0, voiceServer: 0, rawVoiceState: 0, rawVoiceServer: 0, voiceEventGuildMismatch: 0, voiceEventChannelMismatch: 0, samples: [] };
  const onRaw = (packet) => {
    if (!['VOICE_STATE_UPDATE', 'VOICE_SERVER_UPDATE'].includes(packet?.t)) return;
    const data = packet.d || {};
    const isState = packet.t === 'VOICE_STATE_UPDATE';
    const isOwn = isState && String(data.user_id) === String(client.user?.id);
    const guildMatches = !data.guild_id || String(data.guild_id) === String(guildId);
    const channelMatches = !isState || data.channel_id == null || String(data.channel_id) === String(channelId);
    if (isState && isOwn) {
      if (!guildMatches) events.voiceEventGuildMismatch += 1;
      if (!channelMatches) events.voiceEventChannelMismatch += 1;
      if (guildMatches && channelMatches) events.rawVoiceState += 1;
    } else if (!isState && guildMatches) {
      events.rawVoiceServer += 1;
    }
    if (events.samples.length < 12 && (isOwn || (!isState && guildMatches))) events.samples.push({ type: packet.t, guildId: data.guild_id ?? null, channelId: data.channel_id ?? null, endpoint: data.endpoint ?? null, hasToken: Boolean(data.token), hasSessionId: Boolean(data.session_id), isOwn });
  };
  const onVoiceState = (data) => { events.voiceState += 1; if (events.samples.length < 12) events.samples.push({ type: 'streamer:VOICE_STATE_UPDATE', guildId: data?.guild_id ?? null, channelId: data?.channel_id ?? null, hasSessionId: Boolean(data?.session_id) }); };
  const onVoiceServer = (data) => { events.voiceServer += 1; if (events.samples.length < 12) events.samples.push({ type: 'streamer:VOICE_SERVER_UPDATE', guildId: data?.guild_id ?? null, endpoint: data?.endpoint ?? null, hasToken: Boolean(data?.token) }); };
  client?.on?.('raw', onRaw);
  streamer?._gatewayEmitter?.on?.('VOICE_STATE_UPDATE', onVoiceState);
  streamer?._gatewayEmitter?.on?.('VOICE_SERVER_UPDATE', onVoiceServer);
  logMediaEvent('info', 'media.join.diagnostics_start', { ...context, diagnostics: mediaJoinDiagnostics(client, streamer, guildId, channelId, events) });
  try {
    return await waitForMediaStep(streamer, streamer.joinVoice(guildId, channelId), timeoutMs, 'Dedicated media voice connection timed out', isCurrent);
  } catch (error) {
    if (!isCurrent()) throw error;
    const diagnostics = mediaJoinDiagnostics(client, streamer, guildId, channelId, events);
    logMediaEvent('error', 'media.join.diagnostics_failed', { ...context, error: error?.message || String(error), diagnostics });
    const waiting = [];
    if (!diagnostics.gatewayReady) waiting.push('gateway-not-ready');
    if (!diagnostics.hasSession) waiting.push('VOICE_STATE_UPDATE/session');
    if (!diagnostics.hasVoiceToken) waiting.push('VOICE_SERVER_UPDATE/token');
    if (!diagnostics.voiceSocketStarted) waiting.push('voice-socket-not-started');
    if (diagnostics.voiceSocketStarted && !diagnostics.voiceSocketOpen) waiting.push('voice-socket-not-open');
    if (diagnostics.voiceSocketOpen && !diagnostics.webRtcReady) waiting.push('voice-websocket/WebRTC');
    const ended = transportProblem(streamer);
    const detail = ended ? 'voice-connection-ended' : waiting.length ? waiting.join(', ') : 'unknown-join-stage';
    logMediaEvent('error', 'media.join.failure_classified', { ...context, stage: detail, hints: diagnostics.failureHints, diagnostics });
    // The full diagnostics are in media-events.log; people only need the stage.
    throw ended || new Error(`${error?.message || String(error)} (waiting for: ${detail})`);
  } finally {
    client?.off?.('raw', onRaw);
    streamer?._gatewayEmitter?.off?.('VOICE_STATE_UPDATE', onVoiceState);
    streamer?._gatewayEmitter?.off?.('VOICE_SERVER_UPDATE', onVoiceServer);
  }
}
// Discord hands out voice-server details only when an account enters a room. An
// account that is already inside gets none, and the media handshake would wait
// for a VOICE_SERVER_UPDATE that never comes. So it leaves and comes back.
async function enterRoomWithStreamer(client, streamer, guildId, channelId, voiceFlags, context, isCurrent = () => true) {
  const { account } = context;
  beginRoomMove(account);
  let left = null;
  try {
    if (!isCurrent()) throw new Error('Media start cancelled by a newer account operation');
    const room = currentVoiceRoom(client);
    if (room) {
      left = await sendVoiceOpConfirmed(client, room.guildId, null, {}, 3000);
      if (!left.ok) left = await sendVoiceOpConfirmed(client, room.guildId, null, {}, 3000);
      if (!left.ok) throw new Error(`Could not re-enter the voice room for media: ${left.error}`);
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    // Somebody else can have taken the last place meanwhile.
    const target = validateTarget(client, guildId, channelId);
    if (!target.ok) throw new Error(target.error);
    return await joinMediaVoiceWithDiagnostics(client, streamer, guildId, channelId, MEDIA_JOIN_TIMEOUT_MS, context, isCurrent);
  } catch (error) {
    // A failed handshake must not cost the account its room.
    if (left?.ok && !currentVoiceRoom(client) && getClient(account) === client) {
      const target = validateTarget(client, guildId, channelId);
      const back = target.ok ? await enterVoiceRoom(client, guildId, channelId, voiceFlags, 4000) : target;
      if (!back.ok) {
        logMediaEvent('warn', 'media.room_not_restored', { ...context, guildId, channelId, error: back.error });
        scheduleVoiceRestore(account, 'media-start-failed', 0, context.mediaKind);
      }
    }
    throw error;
  } finally { endRoomMove(account); }
}
function waitForWebRtcReady(streamer, timeoutMs = 6000, isCurrent = () => true) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const startedAt = Date.now();
    const cleanup = () => { if (timer) clearTimeout(timer); timer = null; };
    const check = () => {
      if (!isCurrent()) { cleanup(); reject(new Error('WebRTC wait cancelled by a newer operation')); return; }
      if (streamer.voiceConnection?.webRtcConn?.ready === true) { cleanup(); resolve(); return; }
      if (Date.now() - startedAt >= timeoutMs) { cleanup(); reject(new Error('Camera WebRTC media transport was not ready')); return; }
      timer = setTimeout(check, 150);
    };
    check();
  });
}
function waitForMediaReadiness(streamer, mediaKind, timeoutMs, isCurrent = () => true) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const startedAt = Date.now();
    const cleanup = () => { if (timer) clearTimeout(timer); timer = null; };
    const check = () => {
      if (!isCurrent()) { cleanup(); reject(new Error('Media readiness wait cancelled by a newer operation')); return; }
      const problem = transportProblem(streamer);
      if (problem) { cleanup(); reject(problem); return; }
      const voiceReady = streamer.voiceConnection?.webRtcConn?.ready === true;
      const mediaReady = mediaKind === 'camera' || streamer.voiceConnection?.streamConnection?.webRtcConn?.ready === true;
      if (voiceReady && mediaReady) { cleanup(); resolve(); return; }
      if (Date.now() - startedAt >= timeoutMs) {
        // The voice server has agreed by now, and the media itself goes over UDP.
        cleanup(); reject(new Error(`WebRTC media transport was not ready after ${Math.round(timeoutMs / 1000)} seconds (this hosting may block UDP)`));
        return;
      }
      timer = setTimeout(check, 150);
    };
    check();
  });
}
function primaryVoiceTransportReady(connection) {
  const udp = connection?.sockets?.udp;
  return connection?.status === 0
    && !!udp?.socket
    && !!udp?.discordAddress
    && Number(udp?.discordPort) > 0
    && !!udp?.localAddress
    && Number(udp?.localPort) > 0;
}
function cleanupTimedOutPrimaryVoice(client, channelId, expectedConnection = null) {
  const connection = client?.voice?.connection;
  if (!connection) return false;
  if (expectedConnection && connection !== expectedConnection) return false;
  const currentChannelId = voiceConnectionChannelId(connection);
  if (currentChannelId && String(currentChannelId) !== String(channelId)) return false;
  try { connection._disconnect?.(); } catch {}
  try { connection.stop?.(); } catch {}
  try { if (client.voice.connection === connection) client.voice.connection = null; } catch {}
  return true;
}
async function ensurePrimaryVoiceConnectionReady(client, guildId, channelId, session = {}) {
  let connection = client?.voice?.connection;
  const targetChannelId = String(channelId);
  if (String(voiceConnectionChannelId(connection) || '') === targetChannelId && primaryVoiceTransportReady(connection)) {
    return { ok: true, connection, recovered: false };
  }
  const shard = getGatewayShard(client);
  if (!shard || shard.status !== 0) return { ok: false, error: `Discord Gateway is not ready (status=${shard?.status ?? 'unavailable'}); reconnect the account before starting camera` };
  const cached = readCachedGatewayVoiceState(client, guildId);
  if (cached && String(cached.channelId || '') !== targetChannelId) return { ok: false, error: 'The account is no longer in the selected voice room' };
  if (!cached && String(voiceConnectionChannelId(connection) || '') !== targetChannelId) return { ok: false, error: 'The account has no confirmed voice state for the selected room' };
  if (connection?.streamConnection) return { ok: false, error: 'A screen-share transport is still active; stop it before rebuilding the camera voice connection' };
  const channel = client?.guilds?.cache?.get?.(guildId)?.channels?.cache?.get?.(channelId);
  if (!channel || typeof client?.voice?.joinChannel !== 'function') return { ok: false, error: 'VoiceManager or the selected voice room is unavailable for camera recovery' };
  try {
    if (connection) {
      try { connection._disconnect?.(); } catch {}
      try { if (client.voice.connection === connection) client.voice.connection = null; } catch {}
    }
    const reconnected = await withTimeout(client.voice.joinChannel(channel, {
      selfMute: !!session.selfMute,
      selfDeaf: false,
      selfVideo: false,
    }), MEDIA_JOIN_TIMEOUT_MS, 'Primary voice connection did not become ready for camera', {
      onTimeout: () => cleanupTimedOutPrimaryVoice(client, targetChannelId),
      onSettledAfterTimeout: () => cleanupTimedOutPrimaryVoice(client, targetChannelId),
    });
    connection = client.voice.connection || reconnected;
    if (String(voiceConnectionChannelId(connection) || '') !== targetChannelId || !primaryVoiceTransportReady(connection)) {
      try { connection?._disconnect?.(); } catch {}
      try { if (client.voice.connection === connection) client.voice.connection = null; } catch {}
      return { ok: false, error: 'Primary voice connection rejoined, but its UDP media transport is still not ready' };
    }
    logMediaEvent('info', 'media.camera_primary_voice_recovered', { account: client.user?.username || client.user?.id || 'account', guildId, channelId: targetChannelId });
    return { ok: true, connection, recovered: true };
  } catch (error) {
    const failedConnection = client?.voice?.connection;
    try { failedConnection?._disconnect?.(); } catch {}
    try { if (client?.voice?.connection === failedConnection) client.voice.connection = null; } catch {}
    return { ok: false, error: `Primary voice connection could not be recovered for camera: ${error?.message || String(error)}` };
  }
}
function waitForPrimaryVideoReady(connection, dispatcher, timeoutMs = 8000) {
  if (connection?.videoStatus === true) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearInterval(check);
      clearTimeout(timer);
      dispatcher?.off?.('error', onError);
      dispatcher?.off?.('finish', onFinish);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve();
    };
    const onError = (error) => finish(error || new Error('Primary camera dispatcher failed'));
    const onFinish = () => finish(new Error('Camera dispatcher ended before sending video'));
    const check = setInterval(() => { if (connection?.videoStatus === true) finish(); }, 100);
    const timer = setTimeout(() => finish(new Error('Primary voice connection did not start camera video packets')), timeoutMs);
    dispatcher?.once?.('error', onError);
    dispatcher?.once?.('finish', onFinish);
    if (connection?.videoStatus === true) finish();
  });
}
async function resetFailedCameraState(client, connection, guildId, channelId, session = {}, dispatcher = null, confirmVoiceState = sendVoiceOpConfirmed) {
  try { dispatcher?.destroy?.(); } catch {}
  const current = readGatewayVoiceState(client, guildId);
  if (!current?.channelId || String(current.channelId) !== String(channelId)) {
    return { ok: false, cancelled: true, error: 'Camera cleanup skipped because the account moved from the failed voice room' };
  }
  try {
    if (connection && String(voiceConnectionChannelId(connection) || '') === String(channelId)) connection.setVideoStatus?.(false);
  } catch {}
  try {
    return await confirmVoiceState(client, guildId, channelId, {
      selfMute: !!current.selfMute,
      selfDeaf: false,
      selfVideo: false,
      selfStream: false,
      confirmOmittedFalseFlags: ['selfVideo', 'selfStream'],
    }, 3000);
  } catch (error) {
    return failureResultFromError(error);
  }
}
async function retryMediaTransportImmediately(run, maxAttempts = 1, context = {}) {
  let last = { ok: false, error: 'Media transport failed' };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try { last = await run(attempt); }
    catch (error) { last = failureResultFromError(error); }
    if (last?.ok || last?.cancelled || isHardMediaFailure(last) || isRateLimitFailure(last) || !retryableError(last) || attempt === maxAttempts) return { ...last, attempts: attempt };
    logMediaEvent('warn', 'media.primary_retry_immediate', { ...context, attempt, nextAttempt: attempt + 1, error: last?.error || 'media start failed' });
    await new Promise((resolve) => setTimeout(resolve, retryDelayWithJitter(attempt - 1, 1000, 5000)));
  }
  return { ...last, attempts: maxAttempts };
}
function primaryMediaTransportIsActive(name, guildId, channelId, mediaKind, activeOverride = null, clientOverride = null) {
  const client = clientOverride || getClient(name);
  const active = activeOverride || syntheticStreams.get(name);
  const connection = client?.voice?.connection;
  const dispatcher = active?.dispatcher;
  if (!active || active.mediaKind !== mediaKind || String(active.guildId) !== String(guildId)
      || String(active.channelId) !== String(channelId) || active.completedAt || active.restarting
      || !dispatcher || dispatcher.destroyed || dispatcher.writableEnded || dispatcher.writableFinished
      || active.connection !== connection) return false;
  if (connection?.status !== 0) return false;
  if (mediaKind === 'camera') return connection?.videoStatus === true;
  return !!active.streamConnection
    && connection?.streamConnection === active.streamConnection
    && active.streamConnection.status === 0;
}
function mediaWatchdogReadiness(session, client, active = syntheticStreams.get(session?.name)) {
  const expectedKind = session?.selfStream ? 'go-live' : session?.selfVideo ? 'camera' : null;
  const primaryTransport = !!active?.connection && active.connection === client?.voice?.connection;
  const dedicatedTransport = active?.streamer?.voiceConnection;
  const targetMatches = !!expectedKind && active?.mediaKind === expectedKind
    && String(active.guildId) === String(session.guildId)
    && String(active.channelId) === String(session.channelId);
  const voiceReady = primaryTransport
    ? active.connection.status === 0
    : dedicatedTransport?.webRtcConn?.ready === true;
  const mediaReady = primaryTransport
    ? primaryMediaTransportIsActive(session.name, session.guildId, session.channelId, expectedKind, active, client)
    : expectedKind === 'camera'
      ? voiceReady
      : dedicatedTransport?.streamConnection?.webRtcConn?.ready === true;
  const sourceReady = primaryTransport
    ? !!active.dispatcher && !active.dispatcher.destroyed && !active.dispatcher.writableEnded && !active.dispatcher.writableFinished
    : !!active?.picture && !active.picture.stopped;
  return { expectedKind, primaryTransport, targetMatches, voiceReady, mediaReady, sourceReady };
}
function mediaTransportReadyForTarget(name, guildId, channelId, mediaKind, active = syntheticStreams.get(name), client = getClient(name)) {
  if (!active) return false;
  const session = { name, guildId, channelId, selfVideo: mediaKind === 'camera', selfStream: mediaKind === 'go-live' };
  const readiness = mediaWatchdogReadiness(session, client, active);
  return readiness.targetMatches && readiness.voiceReady && readiness.mediaReady && readiness.sourceReady;
}
function primaryMediaTransportCheck(connection, mediaKind, channelId) {
  if (!connection) return { ok: false, reason: 'primary-voice-connection-missing' };
  const connectionChannelId = voiceConnectionChannelId(connection);
  if (connectionChannelId && String(connectionChannelId) !== String(channelId)) {
    return { ok: false, reason: 'primary-voice-connection-in-another-room' };
  }
  const method = mediaKind === 'camera' ? 'playVideo' : 'createStreamConnection';
  if (typeof connection[method] !== 'function') {
    return { ok: false, reason: `primary-voice-connection-missing-${method}` };
  }
  return { ok: true, method };
}
function dedicatedMediaFallbackAllowed(client) {
  // Primary mode intentionally has a single voice owner. A Streamer fallback
  // would open a second Gateway voice handshake after primary setup failed,
  // recreating the missing VOICE_SERVER_UPDATE / 20-second timeout loop.
  return MEDIA_TRANSPORT_MODE !== 'primary' && !client?.voice?.connection;
}
function releasePrimaryVoiceForStreamer(client, context = {}) {
  const connection = client?.voice?.connection;
  if (!connection) return false;
  attachVoiceTransportErrorHandler(connection, { ...context, transport: 'voice' });
  guardVoiceWebSocketTeardown(connection, { ...context, transport: 'voice' });
  try {
    if (typeof connection._disconnect === 'function') connection._disconnect();
    else connection.disconnect?.();
  } catch {}
  try { if (client.voice.connection === connection) client.voice.connection = null; } catch {}
  return true;
}
async function startBuiltInGoLive(name, guildId, session, mediaKind = 'go-live', isCurrent = () => true) {
  const client = getClient(name);
  const target = validateMediaTarget(client, guildId, session.channelId);
  if (!target.ok) return { ok: false, error: target.error };
  let connection = client?.voice?.connection;
  if (mediaKind !== 'camera' && (!connection || voiceConnectionChannelId(connection) !== String(session.channelId))) return { ok: false, error: 'The account has no active voice connection' };
  if (mediaKind === 'camera' && connection && voiceConnectionChannelId(connection) && voiceConnectionChannelId(connection) !== String(session.channelId)) return { ok: false, error: 'The account has moved to another voice room' };
  const cooldownError = primaryMediaRetryError(name, guildId, session.channelId, mediaKind);
  if (cooldownError) return { ok: false, error: cooldownError, cooldown: true, retryAfterMs: primaryMediaRetryAfterMs(name, guildId, session.channelId, mediaKind) };
  if (mediaKind === 'camera') {
    const primary = await ensurePrimaryVoiceConnectionReady(client, guildId, session.channelId, session);
    if (!primary.ok) return primary;
    connection = primary.connection;
  }
  compactPrimaryVoiceClosingListeners(connection);
  // playVideo() starts FFmpeg internally. Feed it the reusable one-hour file
  // instead of starting a second FFmpeg producer for every account.
  const source = ensureSyntheticVideo();
  let result = await retryMediaTransportImmediately(async (attempt) => {
    let streamConnection;
    let pendingStreamConnection;
    let dispatcher;
    let active;
    try {
      if (!isCurrent()) return { ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' };
      if (mediaKind === 'camera') {
        // Camera video belongs to the existing VoiceConnection. A StreamConnection
        // is Discord's separate Go Live transport and will display this as Live.
        if (typeof connection.playVideo !== 'function') throw new Error('Primary voice connection does not support camera video');
        dispatcher = connection.playVideo(source, { fps: 15, presetH26x: 'superfast', bitrate: 300, inputFFmpegArgs: ['-stream_loop', '-1', '-re'], outputFFmpegArgs: ['-g', '30'] });
      } else {
        // A retry creates a brand-new StreamConnection on the existing primary
        // voice session; it never opens a competing Gateway/voice handshake.
        const connecting = connection.createStreamConnection();
        pendingStreamConnection = connection.streamConnection;
        attachVoiceTransportErrorHandler(pendingStreamConnection, { account: name, transport: 'primary-stream', guildId, channelId: session.channelId });
        streamConnection = await withTimeout(connecting, MEDIA_STREAM_TIMEOUT_MS, `Discord media connection timed out after ${Math.round(MEDIA_STREAM_TIMEOUT_MS / 1000)} seconds`, {
          onTimeout: () => cleanupPrimaryStreamAttempt(connection, pendingStreamConnection || connection.streamConnection),
          onSettledAfterTimeout: () => cleanupPrimaryStreamAttempt(connection, pendingStreamConnection || connection.streamConnection),
        });
        pendingStreamConnection = streamConnection;
        dispatcher = await playPrimaryMediaAndWait(streamConnection, source, Promise.resolve(), isCurrent);
      }
      active = { connection, streamConnection, dispatcher, guildId, channelId: session.channelId, mediaKind };
      syntheticStreams.set(name, active);
      const restartPrimaryMedia = (reason, error) => {
        if (syntheticStreams.get(name) !== active || active.restarting) return;
        active.restarting = true;
        logMediaEvent('error', 'stream.runtime_failed', { account: name, guildId, channelId: session.channelId, mediaKind, live: active.live === true, error: error ? error.message || String(error) : 'It stopped by itself' });
        stopSyntheticStream(name, { silent: true, preserveRestartState: true });
        active.restarting = false;
        scheduleMediaRestart(name, active, reason, error || reason);
      };
      dispatcher.on?.('error', (error) => restartPrimaryMedia('primary dispatcher failed', error));
      dispatcher.once?.('finish', () => restartPrimaryMedia('primary dispatcher finished'));
      const confirmed = await sendVoiceOpConfirmed(client, guildId, session.channelId, mediaKind === 'camera'
        ? { selfMute: !!session.selfMute, selfDeaf: false, selfVideo: true, selfStream: false }
        : { selfMute: !!session.selfMute, selfDeaf: false, selfVideo: false, selfStream: true }, 3000);
      if (!confirmed.ok) throw new Error(confirmed.error || `Discord did not confirm ${mediaKind === 'camera' ? 'Camera' : 'Go Live'} state`);
      if (mediaKind === 'camera') await waitForPrimaryVideoReady(connection, dispatcher);
      active.live = true;
      return { ok: true };
    } catch (error) {
      // Gateway confirmation may time out after Discord already accepted the
      // media transport. Verify the live transport before tearing it down or
      // issuing another create/start that could stop the working stream.
      if (primaryMediaTransportIsActive(name, guildId, session.channelId, mediaKind)) {
        clearPrimaryMediaFailure(name);
        if (active) active.live = true;
        logMediaEvent('warn', 'media.active_after_confirmation_timeout', { account: name, guildId, channelId: session.channelId, mediaKind, attempt, error: error?.message || String(error), transportVerified: true });
        return { ok: true, verifiedActive: true, stateConfirmed: false };
      }
      // Tear down the failed transport before the scheduler can create a fresh
      // one. Camera uses the room's primary voice connection, so only its
      // dispatcher/video flags are reset; the voice room and mute state survive.
      const wasTracked = !!active && syntheticStreams.get(name) === active;
      if (wasTracked) {
        active.restarting = true;
        stopSyntheticStream(name, { silent: true, invalidate: false });
      }
      else {
        if (mediaKind !== 'camera') {
          try { dispatcher?.destroy?.(); } catch {}
          cleanupPrimaryStreamAttempt(connection, streamConnection || pendingStreamConnection || connection.streamConnection);
        }
      }
      if (mediaKind === 'camera') {
        const reset = await resetFailedCameraState(client, connection, guildId, session.channelId, session, wasTracked ? null : dispatcher);
        if (!reset?.ok) logMediaEvent('warn', 'media.camera_state_reset_unconfirmed', { account: name, guildId, channelId: session.channelId, error: reset?.error || 'Camera state reset was not confirmed' });
      }
      logMediaEvent('warn', 'media.primary_attempt_failed', { account: name, guildId, channelId: session.channelId, mediaKind, attempt, error: error?.message || String(error) });
      return failureResultFromError(error);
    }
  }, 1, { account: name, guildId, channelId: session.channelId, mediaKind });
  return result;
}
function voiceConnectionChannelId(connection) {
  return connection?.channel?.id ?? connection?.channelId ?? connection?.channel_id ?? null;
}
async function startSyntheticStream(name, guildId, mediaKind = 'go-live', desiredState = null) {
  if (actionsAheadOfMedia.has(String(name))) return { ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' };
  const generation = Number(mediaRunGenerations.get(name) || 0);
  const sequence = ++mediaStartSequence;
  let queue = mediaStartQueues.get(name);
  if (!queue) { queue = { items: [], running: false }; mediaStartQueues.set(name, queue); }
  const position = queue.items.length + (queue.running ? 1 : 0) + 1;
  logMediaEvent('info', 'media.queue_enter', { sequence, account: name, guildId, mediaKind, position, queueDepth: queue.items.length + (queue.running ? 1 : 0) });
  const result = await new Promise((resolve) => {
    queue.items.push({ sequence, name, guildId, mediaKind, desiredState, generation, resolve });
    processMediaStartQueue(name);
  });
  return result;
}
// The account stays locked while a camera or Go Live connects: up to 20 seconds
// per attempt. What the user asks for next must not wait for that.
function cancelMediaStart(name) {
  if (!mediaStartQueues.has(name)) return null;
  const mediaKind = startingMediaKind(name);
  mediaRunGenerations.set(name, Number(mediaRunGenerations.get(name) || 0) + 1);
  cancelQueuedGlobalMediaStartsForAccount(name);
  return mediaKind;
}
// A camera or Go Live that a state cycle asked for ends with that cycle: one that
// is still connecting, and the next try of one that failed. A live one stays on,
// and so does everything the user chose by hand since.
function endMediaStartOfCycle(task, name) {
  if (rotationAccountPaused(task, name) || task.manualHolds?.[name]) return;
  clearTimeout(pendingMediaRestarts.get(name));
  pendingMediaRestarts.delete(name);
  mediaRestartAttempts.delete(name);
  cancelMediaStart(name);
}
// The newest camera or Go Live that waits for its turn or connects.
function startingMediaKind(name) {
  const { items = [], current } = mediaStartQueues.get(name) || {};
  const generation = Number(mediaRunGenerations.get(name) || 0);
  return [current, ...items].findLast((item) => item?.generation === generation)?.mediaKind || null;
}
// What the account should have on: that one, one that comes back after an
// interruption, or the live one.
function wantedMediaKind(name) {
  return startingMediaKind(name) || (pendingMediaRestarts.get(name) || syntheticStreams.get(name))?.mediaKind || null;
}
// Ends the start in progress and holds back new ones until the returned function
// is called, which the action does as soon as it has the account for itself. That
// returns the camera or Go Live the account has, or would have if nothing had ended it.
function goAheadOfMediaStart(name) {
  const key = String(name);
  actionsAheadOfMedia.set(key, (actionsAheadOfMedia.get(key) || 0) + 1);
  const ended = cancelMediaStart(key);
  let waiting = true;
  return () => {
    if (waiting) {
      waiting = false;
      const remaining = actionsAheadOfMedia.get(key) - 1;
      if (remaining > 0) actionsAheadOfMedia.set(key, remaining);
      else actionsAheadOfMedia.delete(key);
    }
    return wantedMediaKind(key) || ended;
  };
}
const mediaFlags = (mediaKind) => ({ selfVideo: mediaKind === 'camera', selfStream: mediaKind === 'go-live' });
// Whether a requested voice state replaces the camera or Go Live that is being
// started. Asking for the same one again, or ending another mode, does not.
function replacesMediaStart(name, requestedState) {
  const kind = mediaStartQueues.get(name)?.current?.mediaKind || accountOperations.get(operationKey(name))?.mediaKind;
  if (!kind) return false;
  const flag = kind === 'camera' ? 'selfVideo' : 'selfStream';
  return Object.values(requestedState).includes(true) ? requestedState[flag] !== true : requestedState[flag] === false;
}
function cancelQueuedGlobalMediaStartsForAccount(name) {
  const currentGeneration = Number(mediaRunGenerations.get(name) || 0);
  let removed = 0;
  for (let index = globalMediaStartQueue.length - 1; index >= 0; index -= 1) {
    const item = globalMediaStartQueue[index];
    if (item.name !== name || item.generation === currentGeneration) continue;
    globalMediaStartQueue.splice(index, 1);
    item.resolve({ ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' });
    logMediaEvent('info', 'media.global_queue_cancelled', { sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind });
    removed += 1;
  }
  if (removed) processGlobalMediaStartQueue();
  return removed;
}
function processGlobalMediaStartQueue() {
  clearTimeout(globalMediaStartTimer);
  globalMediaStartTimer = null;
  while (globalMediaStartQueue.length && globalMediaStarts.size < MEDIA_STARTS_AT_ONCE_MAX) {
    const item = globalMediaStartQueue[0];
    if (item.generation !== Number(mediaRunGenerations.get(item.name) || 0)) {
      globalMediaStartQueue.shift();
      item.resolve({ ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' });
      logMediaEvent('info', 'media.global_queue_cancelled', { sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind });
      continue;
    }
    const patienceEndsAt = globalMediaStartActive ? globalMediaStartActive.startedAt + MEDIA_START_PATIENCE_MS : 0;
    const waitMs = Math.max(globalMediaStartNextAt, patienceEndsAt) - Date.now();
    if (waitMs > 0) {
      globalMediaStartTimer = setTimeout(processGlobalMediaStartQueue, waitMs);
      return;
    }
    globalMediaStartQueue.shift();
    item.startedAt = Date.now();
    globalMediaStarts.add(item);
    globalMediaStartActive = item;
    globalMediaStartNextAt = Date.now() + MEDIA_START_GAP_MS;
    logMediaEvent('info', 'media.global_start', { sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind, queueDepth: globalMediaStartQueue.length });
    Promise.resolve().then(item.run).then((result) => {
      item.resolve(result || { ok: false, error: 'Global media start completed without a result' });
    }, (error) => {
      item.resolve(failureResultFromError(error));
    }).finally(() => {
      logMediaEvent('info', 'media.global_complete', { sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind, queueDepth: globalMediaStartQueue.length });
      globalMediaStarts.delete(item);
      if (globalMediaStartActive === item) globalMediaStartActive = null;
      processGlobalMediaStartQueue();
    });
  }
}
function enqueueGlobalMediaStart(item, run) {
  return new Promise((resolve) => {
    globalMediaStartQueue.push({ ...item, run, resolve, enqueuedAt: Date.now() });
    logMediaEvent('info', 'media.global_queue_enter', { sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind, position: globalMediaStartQueue.length });
    processGlobalMediaStartQueue();
  });
}
async function processMediaStartQueue(name) {
  const queue = mediaStartQueues.get(name);
  if (!queue || queue.running) return;
  queue.running = true;
  try {
    while (queue.items.length) {
      const item = queue.items.shift();
      queue.current = item;
      let result;
      const startedAt = Date.now();
      logMediaEvent('info', 'media.queue_start', { sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind, queueDepth: queue.items.length });
      try {
        if (item.generation !== Number(mediaRunGenerations.get(item.name) || 0)) {
          result = { ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' };
        } else {
          result = await enqueueGlobalMediaStart(item, () => startSyntheticStreamUnqueued(item.name, item.guildId, item.mediaKind, item.desiredState, item.generation));
        }
      } catch (error) {
        result = failureResultFromError(error);
      } finally {
        logMediaEvent(result?.ok ? 'info' : 'warn', 'media.queue_complete', {
          sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind,
          channelId: item.desiredState?.channelId || voiceSessions.get(sessionKey(item.name, item.guildId))?.channelId,
          ok: result?.ok === true, cancelled: result?.cancelled === true,
          // Refused in the pause after a failure that is in the log already.
          notTried: result?.cooldown === true || result?.blocked === true,
          durationMs: Date.now() - startedAt, queueDepth: queue.items.length, error: result?.ok ? undefined : result?.error,
        });
        if (result?.ok) {
          clearPrimaryMediaFailure(item.name);
        } else if (!result?.cancelled) {
          const current = voiceSessions.get(sessionKey(item.name, item.guildId));
          const desiredState = { ...(current || {}), ...(item.desiredState || {}) };
          const channelId = desiredState.channelId || current?.channelId;
          if (channelId && ['camera', 'go-live'].includes(item.mediaKind)) {
            const failure = result.blocked
              ? primaryMediaFailureForTarget(item.name, item.guildId, channelId, item.mediaKind)
              : result.cooldown
              ? primaryMediaFailureForTarget(item.name, item.guildId, channelId, item.mediaKind)
              : recordPrimaryMediaFailure(item.name, item.guildId, channelId, item.mediaKind, result);
            const blocked = result.blocked === true || !!failure?.blockedReason;
            result = {
              ...result,
              cooldown: !blocked,
              blocked,
              automaticRetryPaused: blocked,
              retryAfterMs: primaryMediaRetryAfterMs(item.name, item.guildId, channelId, item.mediaKind),
            };
            if (!blocked) {
              scheduleMediaRecovery(item.name, {
                guildId: item.guildId,
                channelId,
                mediaKind: item.mediaKind,
                desiredState: { ...desiredState, selfVideo: item.mediaKind === 'camera', selfStream: item.mediaKind === 'go-live' },
              }, result.error || 'media start failed');
            }
          }
        }
        item.resolve(result || { ok: false, error: 'Media queue item completed without a result' });
      }
    }
  } finally {
    queue.running = false;
    if (queue.items.length) processMediaStartQueue(name);
    else if (mediaStartQueues.get(name) === queue) mediaStartQueues.delete(name);
  }
}
function mediaQueueSnapshot() {
  const queues = [...mediaStartQueues.entries()];
  const items = queues.flatMap(([account, queue]) => queue.items.map((item, index) => ({ sequence: item.sequence, account, guildId: item.guildId, mediaKind: item.mediaKind, position: index + 1 })));
  const active = queues.filter(([, queue]) => queue.running).length;
  const globalItems = globalMediaStartQueue.map((item, index) => ({ sequence: item.sequence, account: item.name, guildId: item.guildId, mediaKind: item.mediaKind, position: index + 1, queuedForMs: Math.max(0, Date.now() - item.enqueuedAt) }));
  return {
    running: active > 0 || !!globalMediaStartActive,
    active,
    pending: items.length,
    items,
    global: {
      concurrency: 1,
      active: globalMediaStartActive ? 1 : 0,
      slow: globalMediaStarts.size - (globalMediaStartActive ? 1 : 0),
      current: globalMediaStartActive ? { sequence: globalMediaStartActive.sequence, account: globalMediaStartActive.name, guildId: globalMediaStartActive.guildId, mediaKind: globalMediaStartActive.mediaKind } : null,
      pending: globalItems.length,
      items: globalItems,
      gapMs: MEDIA_START_GAP_MS,
      nextStartInMs: Math.max(0, globalMediaStartNextAt - Date.now()),
    },
  };
}
function registerAccountStreamer(name, streamer) {
  if (!name || !streamer || (typeof streamer !== 'object' && typeof streamer !== 'function')) throw new TypeError('Account name and Streamer instance are required');
  const owner = streamerOwners.get(streamer);
  if (owner && owner !== name) throw new Error(`Streamer instance is already owned by account ${owner}`);
  streamerOwners.set(streamer, name);
  mediaStreamers.set(name, streamer);
  return streamer;
}
async function startSyntheticStreamUnqueued(name, guildId, mediaKind = 'go-live', desiredState = null, generation = Number(mediaRunGenerations.get(name) || 0)) {
  const pendingRestart = pendingMediaRestarts.get(name);
  if (pendingRestart) { clearTimeout(pendingRestart); pendingMediaRestarts.delete(name); }
  const client = getClient(name);
  const isCurrentRun = () => generation === Number(mediaRunGenerations.get(name) || 0);
  const saved = voiceSessions.get(sessionKey(name, guildId)) || {};
  const observed = client ? readGatewayVoiceState(client, guildId) : null;
  const session = { ...saved, ...(observed || {}), ...(desiredState || {}) };
  for (const key of ['selfMute', 'selfDeaf', 'selfVideo', 'selfStream']) if (typeof observed?.[key] !== 'boolean' && typeof saved?.[key] === 'boolean') session[key] = saved[key];
  if (!isCurrentRun()) return { ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' };
  if (!client || !session?.channelId) return { ok: false, error: 'Account is not in a voice channel' };
  const confirmCamera = () => sendVoiceOpConfirmed(client, guildId, session.channelId, {
    selfMute: !!session.selfMute, selfDeaf: false, selfVideo: true, selfStream: false, confirmOmittedFalseFlags: ['selfStream'],
  }, 3000);
  const existing = syntheticStreams.get(name);
  if (existing && mediaTransportReadyForTarget(name, guildId, session.channelId, mediaKind, existing, client)) {
    clearPrimaryMediaFailure(name);
    // The picture goes on without its icon if Discord lost that flag.
    if (mediaKind === 'camera' && observed?.selfVideo === false) await confirmCamera();
    return { ok: true, verifiedActive: true };
  }
  // Replacing a media transport must not send a voice leave for the account.
  // The primary voice connection owns room membership.
  if (existing) {
    existing.restarting = true;
    stopSyntheticStream(name, { invalidate: false });
  }
  const retryError = primaryMediaRetryError(name, guildId, session.channelId, mediaKind);
  if (retryError) {
    const failure = primaryMediaFailureForTarget(name, guildId, session.channelId, mediaKind);
    return {
      ok: false,
      error: retryError,
      cooldown: !failure?.blockedReason,
      blocked: !!failure?.blockedReason,
      automaticRetryPaused: !!failure?.blockedReason,
      retryAfterMs: primaryMediaRetryAfterMs(name, guildId, session.channelId, mediaKind),
    };
  }
  // Keep the desired media state visible to the watchdog even if the first
  // transport attempt fails before an active stream object is created.
  mediaDesired.set(name, { guildId, channelId: session.channelId, mediaKind });
  const liveTarget = await confirmLiveMediaTarget(client, guildId, session.channelId);
  if (!liveTarget.ok) {
    logMediaEvent('warn', 'media.live_target_changed', { account: name, guildId, channelId: session.channelId, mediaKind, error: liveTarget.error, first: liveTarget.first, second: liveTarget.second });
    return { ok: false, error: liveTarget.error };
  }
  logMediaEvent('info', 'media.live_target_confirmed', { account: name, guildId, channelId: session.channelId, mediaKind, confirmations: 2 });
  const startedAt = Date.now();
  const channel = client.guilds?.cache?.get?.(guildId)?.channels?.cache?.get?.(session.channelId);
  if (!channel) return { ok: false, error: 'Voice channel is not available for streaming' };
  let primaryConnection = client.voice?.connection;
  const gatewayVoiceState = readGatewayVoiceState(client, guildId);
  if (PRIMARY_MEDIA_TRANSPORT_USABLE && !primaryConnection
      && String(gatewayVoiceState?.channelId || '') === String(session.channelId)) {
    logMediaEvent('warn', 'media.primary_voice_session_refresh', { account: name, guildId, channelId: session.channelId, mediaKind, reason: 'gateway-in-room-without-live-connection' });
    const left = await sendVoiceOpConfirmed(client, guildId, null, {
      selfMute: !!session.selfMute, selfDeaf: !!session.selfDeaf, selfVideo: false, selfStream: false,
      confirmOmittedFalseFlags: ['selfVideo', 'selfStream'],
    }, 5000);
    if (!left.ok) {
      logMediaEvent('warn', 'media.primary_voice_session_refresh_failed', { account: name, guildId, channelId: session.channelId, mediaKind, error: left.error });
      return { ok: false, error: `Could not reset the stale Discord voice session: ${left.error}` };
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  // Camera recovery is handled by ensurePrimaryVoiceConnectionReady() inside
  // startBuiltInGoLive(). Do not pre-join here and make it attempt a second
  // VoiceManager join when the first one failed or returned a stale connection.
  if (PRIMARY_MEDIA_TRANSPORT_USABLE && mediaKind !== 'camera'
      && (!primaryConnection || String(voiceConnectionChannelId(primaryConnection)) !== String(session.channelId))
      && typeof client.voice?.joinChannel === 'function') {
    try {
      primaryConnection = await withTimeout(client.voice.joinChannel(channel, {
        selfMute: !!session.selfMute,
        selfDeaf: false,
        selfVideo: false,
      }), MEDIA_JOIN_TIMEOUT_MS, 'Primary voice connection did not become ready', {
        onTimeout: () => cleanupTimedOutPrimaryVoice(client, session.channelId),
        onSettledAfterTimeout: () => cleanupTimedOutPrimaryVoice(client, session.channelId),
      });
      logMediaEvent('info', 'media.primary_voice_ready', { account: name, guildId, channelId: session.channelId, mediaKind, source: 'voice.joinChannel' });
      // Some discord.js-selfbot versions update the manager's connection
      // property after the promise resolves instead of returning the exact
      // object stored there. Always re-read the canonical connection before
      // selecting the media transport.
      primaryConnection = client.voice?.connection || primaryConnection;
    } catch (error) {
      logMediaEvent('warn', 'media.primary_voice_unavailable', { account: name, guildId, channelId: session.channelId, mediaKind, error: error?.message || String(error) });
      primaryConnection = null;
    }
  }
  // A usable primary connection is the only transport. Opening a second
  // Streamer voice connection next to it is what produces the observed
  // state=184/token=missing timeout: Discord can deliver the state event while
  // omitting VOICE_SERVER_UPDATE for the competing transport.
  const primaryCheck = primaryMediaTransportCheck(primaryConnection, mediaKind, session.channelId);
  const canEstablishCameraVoice = mediaKind === 'camera' && !primaryConnection;
  if (PRIMARY_MEDIA_TRANSPORT_USABLE && mediaKind === 'go-live' && primaryCheck.ok) {
    try {
      loadNativeWebRtcAddon();
    } catch (error) {
      logMediaEvent('error', 'media.native_addon_unavailable', { account: name, guildId, channelId: session.channelId, mediaKind, transport: 'primary-stream', error: error.message });
      return failureResultFromError(error);
    }
  }
  if (PRIMARY_MEDIA_TRANSPORT_USABLE && (primaryCheck.ok || canEstablishCameraVoice)) {
    logMediaEvent('info', 'media.primary_transport_selected', { account: name, guildId, channelId: session.channelId, mediaKind, method: primaryCheck.method || 'ensure-primary-voice' });
    const primaryResult = await startBuiltInGoLive(name, guildId, session, mediaKind, isCurrentRun);
    if (primaryResult.ok) {
      mediaDesired.set(name, { guildId, channelId: session.channelId, mediaKind });
      mediaRestartAttempts.delete(name);
      logMediaEvent('info', 'media.ready', { account: name, guildId, channelId: session.channelId, mediaKind, transport: 'primary-voice', durationMs: Date.now() - startedAt });
      return primaryResult;
    }
    logMediaEvent('warn', 'media.primary_transport_failed', { account: name, guildId, channelId: session.channelId, mediaKind, error: primaryResult.error, fallback: dedicatedMediaFallbackAllowed(client) ? 'dedicated' : 'blocked' });
    if (!dedicatedMediaFallbackAllowed(client)) {
      logMediaEvent('warn', 'media.dedicated_fallback_blocked', { account: name, guildId, channelId: session.channelId, mediaKind, reason: 'primary-voice-connection-still-owned' });
      return primaryResult;
    }
  }
  if (PRIMARY_MEDIA_TRANSPORT_USABLE && !dedicatedMediaFallbackAllowed(client)) {
    const error = `Primary media transport unavailable (${primaryCheck.reason}); dedicated voice fallback is disabled to prevent a competing handshake`;
    logMediaEvent('error', 'media.primary_transport_unavailable', { account: name, guildId, channelId: session.channelId, mediaKind, reason: primaryCheck.reason, primaryConnectionPresent: !!client.voice?.connection });
    logMediaEvent('warn', 'media.dedicated_fallback_blocked', { account: name, guildId, channelId: session.channelId, mediaKind, reason: 'single-primary-transport-mode' });
    return { ok: false, error };
  }
  // Check the native addon before the account leaves its room for the handshake.
  try {
    loadNativeWebRtcAddon();
  } catch (error) {
    logMediaEvent('error', 'media.native_addon_unavailable', { account: name, guildId, channelId: session.channelId, mediaKind, error: error.message });
    return failureResultFromError(error);
  }
  if (releasePrimaryVoiceForStreamer(client, { account: name, guildId, channelId: session.channelId })) {
    logMediaEvent('info', 'media.primary_voice_released_for_streamer', { account: name, guildId, channelId: session.channelId, mediaKind });
  }
  logMediaEvent('info', 'media.dedicated_transport_selected', { account: name, guildId, channelId: session.channelId, mediaKind, mode: 'streamer' });
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const details = { account: name, guildId, channelId: session.channelId, mediaKind, attempt };
    let streamer;
    let active;
    let stage = 'module';
    try {
      const { Streamer } = await loadStreamingLibrary();
      if (!isCurrentRun()) return { ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' };
      // Each media run gets a fresh transport. Reusing a finished transport can
      // silently stop the next camera or Go Live session.
      streamer = createAccountStreamer(Streamer, client);
      registerAccountStreamer(name, streamer);
      installVoiceEventFilter(streamer, client.user?.id, guildId, session.channelId);
      // The library calls signalVideo(false) from joinVoice() to enter the room
      // and later to switch the camera flag. Its default payload deafens the
      // account, so send our own. Only the first call may enter the room: an
      // account that has since moved or left must not be pulled back by a flag.
      // Its connection can end before Discord tells where the account is now.
      let entered = false;
      streamer.signalVideo = (enabled) => {
        if (entered && (transportProblem(streamer) || String(readGatewayVoiceState(client, guildId)?.channelId || '') !== String(session.channelId))) return;
        entered = true;
        streamer.sendOpcode(4, {
          guild_id: guildId,
          channel_id: session.channelId,
          self_mute: !!session.selfMute,
          self_deaf: false,
          self_video: !!enabled,
        });
      };
      stage = 'join-voice';
      logMediaEvent('info', 'media.join.start', { ...details, timeoutMs: MEDIA_JOIN_TIMEOUT_MS });
      let connection = await enterRoomWithStreamer(client, streamer, guildId, session.channelId, { selfMute: !!session.selfMute, selfDeaf: false }, { account: name, mediaKind, attempt }, isCurrentRun);
      logMediaEvent('info', 'media.join.ready', details);
      if (mediaKind === 'camera') streamer.signalVideo(true);
      else {
        stage = 'go-live';
        connection = await waitForMediaStep(streamer, openGoLive(streamer), MEDIA_WEBRTC_TIMEOUT_MS, `Discord did not start the screen share within ${Math.round(MEDIA_WEBRTC_TIMEOUT_MS / 1000)} seconds`, isCurrentRun);
      }
      stage = 'webrtc-ready';
      active = { streamer, guildId, channelId: session.channelId, mediaKind, startedAt };
      active.picture = new PictureSender(streamer, connection, (error) => {
        active.problem = error;
        // Before it is live, the start itself reports this. A stop has replaced it already.
        if (!active.liveSince || syntheticStreams.get(name) !== active) return;
        logMediaEvent('error', 'media.runtime_failed', { account: name, guildId, channelId: session.channelId, mediaKind, error: error.message });
        // Runtime media failures must not turn into a voice-room leave: only the
        // transport ends, and a replacement is scheduled.
        stopSyntheticStream(name, { preserveRestartState: true });
        scheduleMediaRestart(name, active, error.message, error);
      });
      syntheticStreams.set(name, active);
      await waitForMediaReadiness(streamer, mediaKind, MEDIA_WEBRTC_TIMEOUT_MS, isCurrentRun);
      active.picture.start();
      logMediaEvent('info', 'media.webrtc_ready', details);
      // For Go Live, the library's STREAM_CREATE/STREAM_SERVER_UPDATE flow and
      // the ready stream WebRTC connection are the real Discord confirmation.
      // Do not send a second OP4 with self_stream: Streamer.signalStream() owns
      // that state, and a competing OP4 can cancel/replace the live stream.
      if (mediaKind === 'camera') {
        const confirmed = await confirmCamera();
        const most = Number(channel.guild?.maxVideoChannelUsers) || 0;
        if (!confirmed.ok && most && channel.members?.size > most) throw new Error(`Discord allows cameras only in rooms with up to ${most} people`);
        if (!confirmed.ok) throw new Error(confirmed.error || 'Discord did not accept media state');
      }
      if (active.problem) throw active.problem;
      if (!isCurrentRun()) throw new Error('Media start cancelled by a newer account operation');
      if (syntheticStreams.get(name) !== active) throw new Error('Media transport stopped before activation');
      mediaDesired.set(name, { guildId, channelId: session.channelId, mediaKind });
      active.liveSince = Date.now();
      logMediaEvent('info', 'media.ready', { ...details, durationMs: Date.now() - startedAt });
      return { ok: true };
    } catch (error) {
      lastError = error;
      // Clean up only this failed media transport; the account stays in its room.
      active?.picture?.stop();
      if (active && syntheticStreams.get(name) === active) syntheticStreams.delete(name);
      closeStreamer(streamer);
      if (mediaStreamers.get(name) === streamer) mediaStreamers.delete(name);
      logMediaEvent('error', 'media.attempt_failed', { ...details, stage, error: error?.message || String(error) });
      if (attempt === 2 || !isCurrentRun() || isHardMediaFailure(error) || isRateLimitFailure(error)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  const superseded = !isCurrentRun();
  stopSyntheticStream(name);
  // Do not leave a camera icon behind that has no video.
  const room = currentVoiceRoom(client);
  if (room?.selfVideo && room.channelId === String(session.channelId)) {
    await enterVoiceRoom(client, guildId, session.channelId, { selfMute: !!session.selfMute, selfDeaf: false }, 3000);
  }
  if (superseded) return { ok: false, cancelled: true, error: 'Media start cancelled by a newer account operation' };
  return failureResultFromError(lastError || new Error(`Unable to start ${mediaKind}`));
}
async function withAccountLock(name, operation) {
  const key = String(name);
  const previous = accountLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  accountLocks.set(key, current);
  await previous.catch(() => {});
  try { return await operation(); }
  finally { release(); if (accountLocks.get(key) === current) accountLocks.delete(key); }
}

function taskResultSnapshot(result = {}) {
  return { name: result.name, ok: result.ok === true, verifiedActive: result.verifiedActive === true, error: result.ok === true ? null : (result.error || 'فشل التنفيذ'), channelId: result.channelId || null, attemptedChannels: result.attemptedChannels || [], retries: Number(result.retries || 0), at: Date.now() };
}
function recordTaskResult(task, result) {
  // A newer action took over the account; the task did not fail.
  if (result.stale) return result;
  const snapshot = taskResultSnapshot(result);
  task.accountStatus = { ...(task.accountStatus || {}), [snapshot.name]: snapshot };
  task.lastResults = [...(task.lastResults || []).filter((item) => item.name !== snapshot.name), snapshot];
  emitLive('task.account.updated', { id: task.id, taskType: task.type || (task.channels ? 'rotation' : 'cycle'), result: snapshot, nextAt: task.nextAt, currentIdx: task.currentIdx, active: task.active !== false });
  return result;
}
function rotationPreferredChannel(name, task, index = 0, randomTarget = null) {
  if (randomTarget) return randomTarget;
  const current = voiceSessions.get(sessionKey(name, task.guildId));
  // A kicked account has no live session. Rejoin the last confirmed room first;
  // this is different from normal rotation, where the next room is always used.
  if (!current?.channelId && task.accountTargets?.[name]) return task.accountTargets[name];
  const ids = task.channels || [];
  const currentIndex = ids.indexOf(current?.channelId);
  return ids[currentIndex >= 0 ? (currentIndex + 1) % ids.length : (task.currentIdx + index) % ids.length];
}
function rotationResumeChannel(name, task) {
  const ids = task.channels || [];
  if (!ids.length) return null;
  const current = voiceSessions.get(sessionKey(name, task.guildId))?.channelId || task.accountTargets?.[name] || null;
  if (task.randomOrder) return randomRotationTargets([name], ids, () => current).get(name) || ids[0];
  const currentIndex = ids.indexOf(current);
  return ids[currentIndex >= 0 ? (currentIndex + 1) % ids.length : 0];
}
async function moveRotationAccount(name, task, preferredChannelId, opts = {}) {
  const ids = [...(task.channels || [])];
  if (!ids.length) return { name, ok: false, error: 'No rotation rooms configured' };
  const runToken = opts.runToken == null ? Number(task.runToken || 0) : Number(opts.runToken);
  const isCurrentRotation = () => task.active !== false && Number(task.runToken || 0) === runToken && (task.accounts || []).includes(name);
  const canContinue = () => isCurrentRotation() && !rotationAccountPaused(task, name);
  const interrupted = () => ({ name, ok: true, skipped: true, stale: !isCurrentRotation(), paused: rotationAccountPaused(task, name), channelId: task.accountTargets?.[name] || null });
  if (task.manualHolds) delete task.manualHolds[name];
  const start = Math.max(0, ids.indexOf(preferredChannelId));
  const attemptedChannels = [];
  let result = { name, ok: false, error: 'All rotation rooms failed' };
  for (const channelId of [...ids.slice(start), ...ids.slice(0, start)]) {
    if (!canContinue()) return interrupted();
    attemptedChannels.push(channelId);
    // A rotation decides the room and nothing else. Mute, deafen, camera and Go
    // Live stay as they are; a state cycle or the user changes those.
    result = await withResultRetry(() => moveAccount(name, task.guildId, channelId, { ...opts.flags, keepVoiceFlags: true, operationType: 'rotation', isCurrent: canContinue, byHand: opts.byHand }));
    if (!canContinue()) return interrupted();
    if (result.ok) {
      task.accountTargets = { ...(task.accountTargets || {}), [name]: channelId };
      break;
    }
    // These concern the account, not the room: the other rooms would fail too.
    if (result.stale || /not connected|gateway not ready/i.test(String(result.error || ''))) break;
  }
  return { ...result, attemptedChannels };
}
function forgetTaskAccount(task, name) {
  task.accounts = (task.accounts || []).filter((account) => account !== name);
  task.pausedAccounts = (task.pausedAccounts || []).filter((account) => account !== name);
  for (const field of TASK_ACCOUNT_FIELDS) if (task[field]) delete task[field][name];
  task.lastResults = (task.lastResults || []).filter((result) => result?.name !== name);
}
function removeAccountFromAutomationTasks(name, taskTypes = ['rotation', 'cycle'], taskIds = null) {
  let changed = false;
  const allowedTypes = new Set(taskTypes);
  const limitedTaskIds = taskIds ? new Set(taskIds.map(String)) : null;
  for (const [collection, taskType] of [[rotations, 'rotation'], [stateCycles, 'cycle']]) {
    if (!allowedTypes.has(taskType)) continue;
    for (const [id, task] of [...collection.entries()]) {
      if (limitedTaskIds && !limitedTaskIds.has(String(id))) continue;
      if (!(task.accounts || []).includes(name)) continue;
      const operation = accountOperations.get(operationKey(name));
      if (operation && operation.kind === taskType && String(operation.guildId) === String(task.guildId)) {
        const invalidation = beginAccountOperation(name, task.guildId, 'automation-replaced');
        endAccountOperation(invalidation);
      }
      if (taskType === 'cycle') endMediaStartOfCycle(task, name);
      forgetTaskAccount(task, name);
      changed = true;
      if (!task.accounts.length) stopAutomationTask(taskType, id, 'no accounts remaining');
      else {
        if (taskType === 'rotation') task.scheduleNext?.();
        emitLive('task.accounts.removed', { id, taskType, accounts: [name], nextAt: task.nextAt });
      }
    }
  }
  if (changed) persistAutomationTasks();
  return changed;
}
// --- Changing a task that is running -------------------------------------------
// The next step comes one new interval after the last one, and at once if that is over.
function changeTaskInterval(task, intervalMs) {
  const difference = intervalMs - task.intervalMs;
  if (!difference) return;
  const shifted = (at) => Math.max(Date.now() + 1000, Number(at) + difference);
  if (task.type === 'cycle') task.nextAt = shifted(task.nextAt);
  else for (const name of task.accounts) {
    // A paused account has the rest of its interval instead of a time.
    if (rotationAccountPaused(task, name)) task.pausedRemainingMs = { ...(task.pausedRemainingMs || {}), [name]: Math.max(1000, (Number(task.pausedRemainingMs?.[name]) || task.intervalMs) + difference) };
    else task.accountNextAt = { ...(task.accountNextAt || {}), [name]: shifted(rotationAccountDeadline(task, name)) };
  }
  task.intervalMs = intervalMs;
}
// The state of every account is saved as its position in the list, so it moves with the states.
function changeCycleStates(task, states) {
  const positions = task.states.map((before) => states.findIndex((state) => sameVoiceState(state, before)));
  const accountStateIdx = {};
  for (const name of task.accounts) {
    const position = positions[stateCycleIndexForAccount(task, name)] ?? -1;
    if (position >= 0) { accountStateIdx[name] = position; continue; }
    // The task has the state of this account no longer: it keeps it until the
    // next step, but a camera or Go Live that is still being tried ends.
    endMediaStartOfCycle(task, name);
    holdForManualChange(task, name);
  }
  const moveHistory = (history) => compactStateHistory(states, (Array.isArray(history) ? history : []).map((index) => positions[index]));
  task.stateHistory = Object.fromEntries(Object.entries(task.stateHistory || {}).map(([name, history]) => [name, moveHistory(history)]));
  Object.assign(task, { states, accountStateIdx, accountPendingStateIdx: {} });
  delete task.currentStateIdx;
}
/** Continues paused accounts. One that `off` took out of its room goes back there with all its tasks, as with `on`. */
async function continueTaskAccounts(task, accounts) {
  const isAway = (name) => {
    const client = getClient(name);
    return !!client && roomsBeforeOff.has(String(client.user?.id)) && !currentVoiceRoom(client);
  };
  const paused = accounts.filter((name) => rotationAccountPaused(task, name));
  const away = paused.filter(isAway);
  const results = paused.filter((name) => !away.includes(name)).map((name) => ({ name, ...setRotationAccountPaused(task, name, false) }));
  for (const name of away) {
    try { results.push({ name, ...await turnAccountOn(name, getClient(name)) }); }
    catch (error) { results.push({ name, ok: false, error: redact(error?.message || error) }); }
  }
  return results;
}
function stopTasksForAccount(name) {
  stopPlayingSession(name);
  removeAccountFromAutomationTasks(name);
}
function watchdogKey(kind, id, account) { return `${kind}:${id}:${account}`; }
function watchdogIsMismatch(key, mismatch) {
  const previous = watchdogObservations.get(key) || { misses: 0, lastRepairAt: 0 };
  if (!mismatch) {
    watchdogObservations.delete(key);
    return false;
  }
  previous.misses += 1;
  watchdogObservations.set(key, previous);
  return previous.misses >= WATCHDOG_CONFIRMATION_MISSES
    && Date.now() - previous.lastRepairAt >= WATCHDOG_REPAIR_COOLDOWN_MS;
}
function watchdogMarkRepair(key) {
  const previous = watchdogObservations.get(key) || { misses: 0 };
  previous.lastRepairAt = Date.now();
  previous.misses = 0;
  watchdogObservations.set(key, previous);
}
function watchdogForgetMisses(key) {
  const previous = watchdogObservations.get(key);
  if (previous) previous.misses = 0;
}
function isAccountManagedByActiveStateCycle(name, guildId) {
  return [...stateCycles.values()].some((task) => task.active !== false
    && String(task.guildId) === String(guildId)
    && (task.accounts || []).includes(name)
    && !(task.pausedAccounts || []).includes(name));
}
// The cycle whose state the account should be showing right now. A mode the user
// picked by hand replaces it until the cycle's next step.
function activeStateCycleForAccount(name, guildId) {
  return [...stateCycles.values()].find((task) => task.active !== false && !task.running
    && String(task.guildId) === String(guildId)
    && (task.accounts || []).includes(name)
    && !task.manualHolds?.[name]
    && !(task.pausedAccounts || []).includes(name)) || null;
}
function expectedMediaStateIsPresent(actual, channelId, mediaKind) {
  if (!actual?.channelId || String(actual.channelId) !== String(channelId)) return false;
  if (mediaKind === 'camera') return actual.selfVideo === true && actual.selfStream !== true && actual.selfDeaf !== true;
  if (mediaKind === 'go-live') return actual.selfStream === true && actual.selfVideo !== true && actual.selfDeaf !== true;
  return false;
}
async function watchdogRotation(task, account) {
  const client = getClient(account);
  if (!client || !task.active || task.running || rotationAccountPaused(task, account)) return;
  if (task.manualHolds?.[account] || pendingRoomMoves.has(account)) return;
  if (accountOperations.has(operationKey(account, task.guildId))) return;
  const key = watchdogKey('rotation', task.id, account);
  const actual = readGatewayVoiceState(client, task.guildId);
  const actualChannel = actual?.channelId ? String(actual.channelId) : null;
  // Before the first confirmed move any room of the rotation is fine.
  const expectedChannel = task.accountTargets?.[account]
    || ((task.channels || []).includes(actualChannel) ? actualChannel : rotationPreferredChannel(account, task, 0));
  if (!watchdogIsMismatch(key, actualChannel !== String(expectedChannel))) return;
  logMediaEvent('warn', 'watchdog.rotation_repair', { account, guildId: task.guildId, expectedChannel, actualChannel });
  const result = await moveRotationAccount(account, task, expectedChannel);
  if (!result.skipped) recordTaskResult(task, result);
  watchdogMarkRepair(key);
  emitLive('watchdog.repair', { type: 'rotation', account, taskId: task.id, result });
}
/**
 * Whether something is being done with the room, the camera or the Go Live of an account,
 * or is about to be: a start that waits for its turn or connects, the next try after a
 * failure, a move, the way back into its room.
 */
function voiceWorkInProgress(name) {
  return accountLocks.has(name) || accountOperations.has(operationKey(name)) || mediaStartQueues.has(name)
    || pendingMediaRestarts.has(name) || pendingRoomMoves.has(name) || voiceRestoreTimers.has(name);
}
async function watchdogMedia(session) {
  const client = getClient(session.name);
  if (!client || !session.channelId) return;
  // The repairs before this one can have taken a while, and the account moved on meanwhile.
  if (String(voiceSessions.get(sessionKey(session.name, session.guildId))?.channelId || '') !== String(session.channelId)) return;
  const key = watchdogKey('media', session.name, session.guildId);
  // A camera or Go Live that is on its way has not stopped. After a room change it waits for
  // its turn behind those of the other accounts, for longer than two checks take. A repair
  // would wait for the same start, and then act on what was true before it. Without the
  // Gateway nothing can be started either.
  const shardStatus = getGatewayShard(client)?.status;
  if (voiceWorkInProgress(session.name) || (shardStatus !== undefined && shardStatus !== 0)) { watchdogForgetMisses(key); return; }
  const cycle = activeStateCycleForAccount(session.name, session.guildId);
  const cycleState = cycle ? stateCycleStateForAccount(cycle, session.name) : null;
  if (cycle && !cycleState) return;
  // For an active cycle, the persisted cycle step is authoritative even if
  // Discord temporarily omits/reset its voice flags. The watchdog may repair
  // only after multiple consecutive checks confirm the media is truly absent.
  const expectedState = cycleState || session;
  const expectedKind = expectedState.selfStream === true ? 'go-live' : expectedState.selfVideo === true ? 'camera' : null;
  if (!expectedKind) return;
  const failureState = primaryMediaFailureForTarget(session.name, session.guildId, session.channelId, expectedKind);
  if (failureState?.blockedReason) return;
  const retryError = primaryMediaRetryError(session.name, session.guildId, session.channelId, expectedKind);
  if (retryError) {
    scheduleMediaRecovery(session.name, {
      guildId: session.guildId,
      channelId: session.channelId,
      mediaKind: expectedKind,
      desiredState: { ...session, ...expectedState },
    }, 'watchdog waiting for media backoff');
    return;
  }
  const desired = mediaDesired.get(session.name);
  if (!cycle && (!desired || String(desired.guildId) !== String(session.guildId) || String(desired.channelId) !== String(session.channelId))) return;
  if (desired && (String(desired.guildId) !== String(session.guildId) || String(desired.channelId) !== String(session.channelId) || desired.mediaKind !== expectedKind)) return;
  const active = syntheticStreams.get(session.name);
  const monitoredSession = { ...session, ...expectedState, selfVideo: expectedKind === 'camera', selfStream: expectedKind === 'go-live' };
  const readiness = mediaWatchdogReadiness(monitoredSession, client, active);
  const actual = readGatewayVoiceState(client, session.guildId);
  // A PictureSender watches its connection by itself: it waits for a short loss to pass, and
  // ends with the reason when it does not. So as long as it has not stopped, it runs.
  const transportPresent = readiness.targetMatches && readiness.sourceReady
    && (!readiness.primaryTransport || (readiness.voiceReady && readiness.mediaReady));
  // Discord tells when it ends a Go Live, so a running one needs no second proof.
  const statePresent = expectedMediaStateIsPresent(actual, session.channelId, expectedKind)
    || (expectedKind === 'go-live' && transportPresent && String(actual?.channelId || '') === String(session.channelId));
  if (!watchdogIsMismatch(key, !statePresent || !transportPresent)) return;
  const found = { account: session.name, guildId: session.guildId, channelId: session.channelId, mediaKind: expectedKind, statePresent, transportPresent, ...readiness };
  if (transportPresent) logMediaEvent('warn', 'watchdog.media_icon_repair', found);
  // Whatever ends a camera or Go Live is logged and starts it again. This one ended without that.
  else logMediaEvent('error', 'watchdog.media_repair', { ...found, error: `${expectedKind} should run, but ${active ? 'its transport does not' : 'there is none'}` });
  const result = await withAccountLock(session.name, () => cycle
    ? executeStateForAccount(session.name, cycle, expectedState, cycle.runToken)
    : startSyntheticStream(session.name, session.guildId, expectedKind, { ...session, ...expectedState }));
  watchdogMarkRepair(key);
  emitLive('watchdog.repair', { type: 'media', account: session.name, taskId: cycle?.id || null, result });
}
async function runVoiceWatchdog() {
  if (watchdogRunning) return;
  watchdogRunning = true;
  try {
    const repairs = [
      ...[...rotations.values()].flatMap((task) => (task.accounts || []).map((account) => () => watchdogRotation(task, account).catch((error) => logMediaEvent('error', 'watchdog.rotation_failed', { account, taskId: task.id, error: error.message })))),
      // A state cycle owns the voice state until its next step; only the media
      // transport of the current step is checked below.
    ];
    await mapWithConcurrency(repairs, 4, (repair) => repair());
    const mediaSessionsByKey = new Map([...voiceSessions.values()]
      .filter((session) => session.selfStream || session.selfVideo)
      .map((session) => [sessionKey(session.name, session.guildId), session]));
    for (const task of stateCycles.values()) {
      if (task.active === false || task.running) continue;
      for (const name of task.accounts || []) {
        if (task.manualHolds?.[name] || rotationAccountPaused(task, name)) continue;
        const expected = stateCycleStateForAccount(task, name);
        if (!(expected?.selfStream || expected?.selfVideo)) continue;
        const saved = voiceSessions.get(sessionKey(name, task.guildId));
        if (saved?.channelId) mediaSessionsByKey.set(sessionKey(name, task.guildId), { ...saved, ...expected });
      }
    }
    await mapWithConcurrency([...mediaSessionsByKey.values()], 2, (session) => watchdogMedia(session));
    for (const session of playingSessions.values()) {
      const key = watchdogKey('playing', session.account, session.account);
      const mismatch = session.active === true && !session.running && !session.timer;
      if (watchdogIsMismatch(key, mismatch)) {
        schedulePlaying(session);
        watchdogMarkRepair(key);
        emitLive('watchdog.repair', { type: 'playing', account: session.account });
      }
    }
  } finally {
    watchdogRunning = false;
  }
}
function startVoiceWatchdog() {
  if (startVoiceWatchdog.timer) return startVoiceWatchdog.timer;
  const timer = setInterval(() => { runVoiceWatchdog().catch((error) => logMediaEvent('error', 'watchdog.failed', { error: error.message })); }, WATCHDOG_INTERVAL_MS);
  timer.unref?.();
  startVoiceWatchdog.timer = timer;
  return timer;
}
/** Removes an account with everything that is kept for it. */
function removeAccount(name, source) {
  const token = clients.get(name)?.token || savedAccountRecords.get(name)?.token;
  if (token) removedTokens.set(hashSecret(connectionTokenKey(token)), Date.now());
  const userId = String(clients.get(name)?.client?.user?.id || tokenUserId(token));
  cancelAccountOperation(name);
  if (timedRoomAccountLocked(name)) detachTimedRoomAccount(name);
  stopTasksForAccount(name);
  if (leaveProfileRotations([name])) saveProfileRotations();
  renameInProfileRun(name, null);
  playingSessions.delete(name);
  playingSafety.delete(name);
  persistPlayingSessions();
  stopSyntheticStream(name, { leaveVoice: true });
  for (const leave of [...pendingVoiceLeaves.values()]) if (leave.name === name) clearPendingVoiceLeave(name, leave.guildId);
  if (roomsBeforeOff.delete(userId)) persistAutomationTasks();
  if (tasksToRestore) removeAccountFromSavedTasks(tasksToRestore, name, userId);
  removeSessionsForAccount(name);
  clearConnectedAccountCache(name);
  renameJoinProcess(name, null);
  clients.delete(name);
  forgetPersistedAccount(name);
  persistConnectedAccounts();
  emitLive('account.disconnected', { name, source });
}
/** Closes a connection that cannot go on. The account keeps everything and is connected again after a while. */
function takeAccountOffline(name, reason) {
  const { client, token, savedAt } = clients.get(name);
  cancelAccountOperation(name);
  stopSyntheticStream(name, { leaveVoice: true });
  try { client.destroy?.(); } catch {}
  clearConnectedAccountCache(name);
  clients.delete(name);
  savedAccountRecords.set(name, { name, token, savedAt });
  recordFailedAccount(name, token, new Error(reason), 'connection-failed');
  emitLive('account.offline', { name, error: reason });
}
const RESERVED_ACCOUNT_NAME_MESSAGE = 'A name of 16 hexadecimal characters is reserved for accounts without a name; choose another name';
/** Says at start-up how old the device catalog check is, and how many saved devices still use an older revision. */
function logDeviceCatalogStatus() {
  const status = humanSuite.profiles.catalogStatus();
  console.log(`[devices] catalog revision ${status.revision}; ${status.unverified ? 'values were not checked in full against Discord' : `values checked ${status.reviewedAt}`}`);
  if (status.ageDays !== null && status.ageDays > 60) console.warn(`[devices] the catalog check is ${status.ageDays} days old; update device-catalog.json`);
  const older = humanSuite.profiles.devicesFromOlderCatalog().length;
  if (older > 0) console.log(`[devices] ${older} saved device(s) use an older revision; their version fields are refreshed when the account connects`);
}
/** Asks Discord whose token this is: the cheapest way to see whether it is still accepted. */
function requestTokenOwner(token, clientOptions) {
  const headers = Object.entries(clientOptions.http?.headers || {}).filter(([, value]) => value !== undefined);
  return fetch('https://discord.com/api/v9/users/@me', {
    headers: { ...Object.fromEntries(headers), Authorization: token },
    signal: AbortSignal.timeout(DISCORD_PREFLIGHT_TIMEOUT_MS),
  });
}
const UNCONFIRMED_REFUSAL = 'رفض Discord التوكن مرة ولم يؤكد الرفض';
// A connected account whose token is refused is kept, but its requests are not sent for
// a while: Playing and the page would repeat them for hours, and Discord blocks the
// address of a server that sends many refused requests, with all its accounts. The first
// request after the pause shows whether the token is accepted again.
const REFUSED_REQUESTS_PAUSE_MS = 5 * 60_000;
const REQUESTS_PAUSED = 'يرفض Discord توكن هذا الحساب، فأُوقفت طلباته مؤقتًا. اتصاله مفتوح؛ الصق له توكنًا جديدًا في قسم الحسابات.';
const requestsArePaused = (entry) => Date.now() < (entry?.requestsRefusedUntil || 0);
const requestsPausedError = () => Object.assign(new Error(REQUESTS_PAUSED), { status: 401, httpStatus: 401 });
/**
 * An account whose token Discord refuses is removed at once, and that cannot be
 * undone. So the refusal has to be repeated: one wrong answer during an outage
 * must not cost an account its tasks.
 */
async function refusalIsConfirmed(token, clientOptions) {
  await new Promise((resolve) => setTimeout(resolve, TOKEN_RECHECK_DELAY_MS));
  try { return (await requestTokenOwner(token, clientOptions)).status === 401; }
  catch { return false; }
}
// The last accounts that were removed this way, oldest first. It may happen while
// no page is open, so the page also shows it later.
const REFUSED_ACCOUNTS_KEPT = 50;
const refusedAccounts = readEventLog(REFUSED_ACCOUNTS_FILE, REFUSED_ACCOUNTS_KEPT);
/**
 * Removes the accounts with exactly this token. Another token of the same account is not
 * touched, nor one that differs only in upper and lower case: a mistyped token is refused
 * too, and that says nothing about the saved one.
 */
function removeAccountsOfRefusedToken(token) {
  const refused = normalizeDiscordTokenInput(token);
  const names = new Set([...savedAccountRecords, ...clients].filter(([, account]) => normalizeDiscordTokenInput(account.token) === refused).map(([name]) => name));
  for (const name of names) {
    const record = { name, at: Date.now() };
    refusedAccounts.push(record);
    refusedAccounts.splice(0, refusedAccounts.length - REFUSED_ACCOUNTS_KEPT);
    try { appendEventLog(REFUSED_ACCOUNTS_FILE, record); } catch (error) { console.warn('[accounts] unable to record a refused account:', error.message); }
    console.warn(`[accounts] removed ${name}: Discord refused its token`);
    const client = clients.get(name)?.client;
    removeAccount(name, 'token-refused');
    try { client?.destroy?.(); } catch {}
  }
  return [...names];
}
async function discordPreflightError(response) {
  const status = response.status;
  let body = null;
  try { body = await response.json(); } catch {}
  const error = new Error(status === 401
    ? 'Discord rejected the token or it was revoked'
    : (typeof body?.message === 'string' && body.message) || `Discord token preflight failed (HTTP ${status})`);
  error.status = status;
  if (body && typeof body === 'object') error.rawError = body;
  if (status === 401) {
    error.code = 40001;
    error.nonRetryable = true;
  } else if (Number(body?.code) > 0) {
    error.code = Number(body.code);
  }
  if (status === 429) {
    // Header and body can disagree; honoring the longer one never retries early.
    const seconds = [response.headers?.get?.('retry-after'), body?.retry_after].map(Number).filter((value) => value > 0);
    if (seconds.length) error.retryAfterMs = Math.ceil(Math.max(...seconds) * 1000);
    // Without a JSON answer it comes from the edge of Discord, which limits the
    // address of this server and not one account.
    error.blocksServer = !body;
  }
  return error;
}
function isPermanentConnectionError(error) {
  const status = Number(error?.status || error?.statusCode || error?.httpStatus || 0);
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}
function connectionFailureMessage(error, { saved = false } = {}) {
  const refused = isPermanentConnectionError(error);
  const next = !saved ? '' : refused ? ' الحساب ما زال محفوظًا.' : ' الحساب محفوظ، ويُعاد الاتصال به تلقائيًا.';
  if (discordErrorKind(error) === 'rate-limit') {
    const waitMs = discordRetryAfterMs(error);
    if (waitMs > 120_000) return `Discord يحد من محاولات الاتصال حاليًا؛ انتظر نحو ${Math.ceil(waitMs / 60_000)} دقيقة ثم أعد المحاولة.${next}`;
    if (waitMs > 0) return `Discord يحد من محاولات الاتصال حاليًا؛ انتظر نحو ${Math.ceil(waitMs / 1000)} ثانية ثم أعد المحاولة.${next}`;
    return `Discord يحد من محاولات الاتصال حاليًا؛ انتظر قليلًا ثم أعد المحاولة.${next}`;
  }
  const detail = discordErrorDetails(error, 'Unknown connection error').slice(0, 400);
  return `${refused ? 'رفض Discord الاتصال' : 'فشل اتصال مؤقت مع Discord'}: ${detail}.${next}`;
}
// A longer limit is not waited for: it can last an hour, and meanwhile no other
// account could connect and `time` could not start. The account is tried later.
const MAX_LOGIN_LIMIT_WAIT_MS = 60_000;
let loginsBlockedUntil = 0; // Discord limits the address of this server until then
// A connection that is still being made must not bring back an account that was removed
// meanwhile. One that starts later, with the same token, is wanted again.
const removedTokens = new Map(); // hash of the token -> when its account was removed
const REMOVED_MEANWHILE = 'أُزيل هذا الحساب أثناء الاتصال به';
const wasRemovedSince = (token, at) => removedTokens.get(hashSecret(connectionTokenKey(token))) >= at;
const isSavedToken = (token) => [...savedAccountRecords.values()].some((record) => connectionTokenKey(record.token) === connectionTokenKey(token));
async function connectOneWithRetry(token, name) {
  const normalizedToken = normalizeDiscordTokenInput(token);
  if (!normalizedToken) throw new Error('أدخل بيانات اعتماد Discord للمتابعة.');
  if (/[\r\n\t]/.test(normalizedToken)) throw new Error('أزل فواصل الأسطر أو علامات الاقتباس الزائدة وأدخل بيانات اعتماد واحدة فقط.');
  const maxAttempts = 4;
  const startedAt = Date.now();
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (wasRemovedSince(normalizedToken, startedAt)) throw new Error(REMOVED_MEANWHILE);
    try {
      const blockedMs = loginsBlockedUntil - Date.now();
      if (blockedMs > 0) throw Object.assign(new Error('Discord limits the logins of this server'), { status: 429, retryAfterMs: blockedMs });
      return await connectOne(normalizedToken, name);
    } catch (error) {
      if (wasRemovedSince(normalizedToken, startedAt)) throw new Error(REMOVED_MEANWHILE);
      lastError = error;
      if (error?.code === 'ACCOUNT_CONNECTION_CONFLICT') {
        // Give an already saved account a visible reason; do not list the
        // duplicate as one more failed account.
        const savedName = findCaseInsensitiveKey(savedAccountRecords, String(name || '').trim());
        if (savedName && !clients.has(savedName)) recordFailedAccount(savedName, normalizedToken, error, 'duplicate');
        throw error;
      }
      const kind = discordErrorKind(error);
      if (kind === 'invalid-credential' || isCaptchaChallengeError(error) || isPermanentConnectionError(error)) break;
      // Retry-After is authoritative. Never retry before Discord's requested
      // delay; when Discord omits it, use a conservative fallback delay.
      const retryAfterMs = kind === 'rate-limit' ? Math.max(1000, discordRetryAfterMs(error) || 5000) : 0;
      if (error?.blocksServer) loginsBlockedUntil = Math.max(loginsBlockedUntil, Date.now() + retryAfterMs);
      if (attempt === maxAttempts - 1 || retryAfterMs > MAX_LOGIN_LIMIT_WAIT_MS) break;
      if (kind === 'rate-limit') {
        console.warn(`[discord] rate limited during login; retrying after ${retryAfterMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
        continue;
      }
      const delay = retryDelayWithJitter(attempt, 1000, 30_000);
      console.warn(`[discord] temporary connection failure; retrying in ${delay}ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  const kind = discordErrorKind(lastError);
  if (kind === 'invalid-credential') {
    const removed = removeAccountsOfRefusedToken(normalizedToken);
    throw new Error(removed.length
      ? `رفض Discord التوكن أو أُبطل، فحُذف من اللوحة مع مهامه وإعداداته: ${removed.join('، ')}`
      : 'رفض Discord التوكن أو أُبطل');
  }
  const finalName = offlineSavedAccountName(null, normalizedToken) || String(name || '').trim().slice(0, 48) || `account-${clients.size + 1}`;
  if (isCaptchaChallengeError(lastError)) {
    const verificationError = new Error(formatDiscordConnectionError(lastError));
    recordFailedAccount(finalName, normalizedToken, verificationError, 'verification-required');
    throw verificationError;
  }
  recordFailedAccount(finalName, normalizedToken, lastError, kind === 'rate-limit' ? 'rate-limited' : isPermanentConnectionError(lastError) ? 'connection-refused' : 'connection-failed');
  throw new Error(connectionFailureMessage(lastError, { saved: !!findCaseInsensitiveKey(savedAccountRecords, finalName) }));
}
// A saved account that could not connect for a passing reason (an outage, a rate
// limit) is tried again after a few minutes, then less often, up to once an hour.
// Otherwise it would stay offline until the next restart.
const accountRetry = { timer: null, rounds: 0 };
function accountsToRetry() {
  return [...savedAccountRecords.values()].filter(({ name }) => !clients.has(name)
    && ['connection-failed', 'rate-limited'].includes(failedAccountRecords.get(name)?.status));
}
const loginLimitLeftMs = (name) => Math.max(0, Number(failedAccountRecords.get(name)?.retryAt || 0) - Date.now());
function scheduleAccountRetry() {
  if (accountRetry.timer) return;
  if (!accountsToRetry().length) { accountRetry.rounds = 0; return; }
  accountRetry.timer = setTimeout(async () => {
    await retryOfflineAccounts();
    accountRetry.timer = null;
    scheduleAccountRetry();
  }, Math.min(60 * 60_000, ACCOUNT_RETRY_MS * 2 ** Math.min(accountRetry.rounds, 6)));
  accountRetry.timer.unref?.();
  accountRetry.rounds += 1;
}
async function retryOfflineAccounts() {
  for (const { name, token } of accountsToRetry()) {
    const release = await acquireAutomationCommandLock(TIMED_ROOM_LIFECYCLE_LOCK);
    try {
      // While the "time" command holds every account in one room, none is added.
      if (!timedRoomOverride && isSavedToken(token) && !clients.has(name) && !loginLimitLeftMs(name)) await connectOneWithRetry(token, name);
    } catch (error) { console.warn(`[accounts] ${name} is still offline:`, redact(error.message)); }
    finally { release(); }
  }
}
function rotationControlledAccounts(guildId) {
  const controlled = new Set();
  for (const task of rotations.values()) {
    if (String(task.guildId) !== String(guildId)) continue;
    for (const name of task.accounts || []) if (!rotationAccountPaused(task, name)) controlled.add(name);
  }
  return controlled;
}
// Voice, camera, and Go Live all share one Discord gateway identity per
// account. Scope operation supersession to the account, not the guild: a room
// move in one guild must cancel stale media/state work started for that
// account elsewhere as well. Keeping guildId in the operation is still useful
// for diagnostics and callers.
function operationKey(name) { return String(name); }
// Long-running work must stay bound to the Discord account it started with, even
// if the display name is migrated or another login takes the same name meanwhile.
function captureAccountIdentity(name) {
  const key = findCaseInsensitiveKey(clients, name);
  if (!key) return null;
  const entry = clients.get(key);
  return { name: key, entry, userId: String(entry?.client?.user?.id || '') };
}
function currentIdentityName(identity) {
  if (!identity) return null;
  for (const [name, entry] of clients.entries()) if (entry === identity.entry) return name;
  // The same Discord user may have reconnected with a new client.
  const replacement = clients.get(identity.name);
  return identity.userId && String(replacement?.client?.user?.id || '') === identity.userId ? identity.name : null;
}
function identityChangedError(name) {
  return Object.assign(new Error(`توقفت العملية: تغيّر اتصال الحساب ${name} أثناء التنفيذ`), { code: 'ACCOUNT_IDENTITY_CHANGED', status: 409, nonRetryable: true });
}
const profileWriteLocks = new Map();
async function withProfileWriteLock(name, worker) {
  const key = String(name).toLocaleLowerCase();
  const previous = profileWriteLocks.get(key) || Promise.resolve();
  const run = previous.then(worker, worker);
  const settled = run.catch(() => {});
  profileWriteLocks.set(key, settled);
  try { return await run; }
  finally { if (profileWriteLocks.get(key) === settled) profileWriteLocks.delete(key); }
}
function accountHasWorkInProgress(name) {
  const lower = String(name).toLocaleLowerCase();
  return accountLocks.has(name) || accountOperations.has(operationKey(name))
    || pendingServerJoins.has(lower) || profileWriteLocks.has(lower)
    || syntheticStreams.has(name) || mediaStreamers.has(name)
    || pendingMediaRestarts.has(name) || pendingRoomMoves.has(name) || timedRoomRejoinTimers.has(name)
    || [...pendingVoiceLeaves.values()].some((item) => item.name === String(name));
}
function cancelAccountOperation(name) {
  const operation = accountOperations.get(operationKey(name));
  if (operation) operation.cancelled = true;
}
function beginAccountOperation(name, guildId, kind) {
  const key = operationKey(name, guildId);
  const previous = accountOperations.get(key);
  const operation = { key, name: String(name), guildId: String(guildId), kind, generation: (previous?.generation || 0) + 1, cancelled: false, startedAt: Date.now() };
  if (previous) previous.cancelled = true;
  accountOperations.set(key, operation);
  return operation;
}
function operationIsCurrent(operation) { return accountOperations.get(operation.key) === operation && !operation.cancelled; }
function endAccountOperation(operation) { if (accountOperations.get(operation.key) === operation) accountOperations.delete(operation.key); }
function taskConflict(accounts, guildId, type) {
  const conflicts = [];
  const activeTasks = type === 'rotation' ? rotations.values() : stateCycles.values();
  for (const task of activeTasks) {
    const overlap = accounts.filter((name) => (task.accounts || []).includes(name));
    if (overlap.length) conflicts.push({ id: task.id, accounts: overlap });
  }
  return conflicts;
}
function taskAccountConflicts(accounts, guildId, type) { return taskConflict(accounts, guildId, type).flatMap((item) => item.accounts); }
function getClient(name) {
  const entry = clients.get(String(name || ''));
  return entry?.client || null;
}
function getGatewayShard(client) {
  return client?.ws?.shards?.first?.() || client?.ws?.shards?.get?.(0) || null;
}
function sendVoiceOp(client, guildId, channelId, opts = {}) {
  try {
    const shard = getGatewayShard(client);
    if (!shard) return { ok: false, error: 'No active gateway shard' };
    if (shard.status !== undefined && shard.status !== 0) return { ok: false, error: `Gateway not ready (status=${shard.status})` };
    shard.send({
      op: 4,
      d: {
        guild_id: guildId,
        channel_id: channelId ?? null,
        self_mute: !!opts.selfMute,
        self_deaf: !!opts.selfDeaf,
        self_video: !!opts.selfVideo,
        self_stream: !!opts.selfStream,
      },
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || 'Unable to send voice state' };
  }
}

// Fixed confirmation flow: timer is allocated before any early failure can call cleanup.
// The old implementation could leave the request pending because clearTimeout() ran
// while `timer` was still in the temporal dead zone.
function sendVoiceOpConfirmed(client, guildId, channelId, opts = {}, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const userId = client?.user?.id;
    if (!userId) return resolve({ ok: false, error: 'Client not ready (no user id)' });
    const optionalFalseFlags = new Set(Array.isArray(opts.confirmOmittedFalseFlags) ? opts.confirmOmittedFalseFlags : []);

    let settled = false;
    let timer = null;
    let verifyTimer = null;
    const cleanup = () => {
      try { client.ws?.off?.('VOICE_STATE_UPDATE', onWsState); } catch {}
      try { client.off?.('voiceStateUpdate', onJsState); } catch {}
      if (timer) clearTimeout(timer);
      if (verifyTimer) clearTimeout(verifyTimer);
      timer = null;
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const matches = (guild, channel) => String(guild) === String(guildId)
      && (channelId == null ? channel == null : String(channel) === String(channelId));
    const stateMatches = (data) => {
      const payload = data?.d?.d || data?.d || data;
      const eventUserId = payload?.user_id ?? payload?.userId ?? payload?.member?.user?.id;
      const eventGuildId = payload?.guild_id ?? payload?.guildId ?? payload?.guild?.id;
      const eventChannelId = payload?.channel_id ?? payload?.channelId ?? payload?.channel?.id ?? null;
      if (!payload || String(eventUserId) !== String(userId) || !matches(eventGuildId, eventChannelId)) return false;
      const flags = [
        ['self_mute', 'selfMute'], ['self_deaf', 'selfDeaf'], ['self_video', 'selfVideo'], ['self_stream', 'selfStream'],
      ];
      return flags.every(([wire, local]) => {
        if (opts[local] === undefined) return true;
        const reported = payload[wire] ?? payload[local];
        if (reported === undefined) return opts[local] === false && optionalFalseFlags.has(local);
        return !!reported === !!opts[local];
      });
    };
    const cachedStateMatches = () => {
      const state = readGatewayVoiceState(client, guildId);
      if (!state || (channelId == null ? state.channelId != null : String(state.channelId) !== String(channelId))) return false;
      return Object.entries(opts).every(([key, value]) => !['selfMute', 'selfDeaf', 'selfVideo', 'selfStream'].includes(key)
        || (state[key] === undefined ? value === false && optionalFalseFlags.has(key) : !!state[key] === !!value));
    };
    const onWsState = (packet) => {
      const data = packet?.d || packet;
      if (stateMatches(data)) finish({ ok: true, confirmed: true });
    };
    const onJsState = (_oldState, newState) => {
      const id = newState?.member?.id || newState?.id || newState?.userId;
      if (String(id) !== String(userId)) return;
      const guild = newState?.guild?.id || newState?.guildId;
      const channel = newState?.channelId ?? newState?.channel_id;
      if (!matches(guild, channel)) return;
      const observed = {
        selfMute: newState?.selfMute ?? newState?.self_mute,
        selfDeaf: newState?.selfDeaf ?? newState?.self_deaf,
        selfVideo: newState?.selfVideo ?? newState?.self_video,
        selfStream: newState?.streaming ?? newState?.selfStream ?? newState?.self_stream,
      };
      const flagsMatch = Object.entries(opts).every(([key, value]) => {
        if (!['selfMute', 'selfDeaf', 'selfVideo', 'selfStream'].includes(key)) return true;
        return observed[key] === undefined ? value === false && optionalFalseFlags.has(key) : !!observed[key] === !!value;
      });
      if (flagsMatch) finish({ ok: true, confirmed: true });
    };

    try { client.ws?.on?.('VOICE_STATE_UPDATE', onWsState); } catch {}
    try { client.on?.('voiceStateUpdate', onJsState); } catch {}
    const verifyUntilDeadline = () => {
      if (settled) return;
      if (cachedStateMatches()) return finish({ ok: true, confirmed: true, source: 'gateway-cache' });
      if (Date.now() >= deadline) return finish({ ok: false, error: 'Discord did not confirm the voice state in time' });
      verifyTimer = setTimeout(verifyUntilDeadline, 250);
    };
    const deadline = Date.now() + timeoutMs;
    timer = setTimeout(verifyUntilDeadline, 250);

    const sent = sendVoiceOp(client, guildId, channelId, opts);
    if (!sent.ok) return finish(sent);
  });
}

function isVoiceChannel(channel) {
  return channel?.type === 'GUILD_VOICE' || channel?.type === 'GUILD_STAGE_VOICE' || channel?.type === 2 || channel?.type === 13;
}
function canJoin(channel, memberOrId) {
  const permissions = channel?.permissionsFor?.(memberOrId);
  return (permissions?.has?.('VIEW_CHANNEL') ?? true) && (permissions?.has?.('CONNECT') ?? true);
}
function canExceedRoomLimit(channel, memberOrId) {
  // Discord lets members with Move Members into a full room.
  return channel?.permissionsFor?.(memberOrId)?.has?.('MOVE_MEMBERS') === true;
}
function validateTarget(client, guildId, channelId, { ignoreCapacity = false } = {}) {
  const guild = client?.guilds?.cache?.get?.(guildId);
  if (!guild) return { ok: false, error: 'Guild not found in this account' };
  const channel = guild.channels?.cache?.get?.(channelId);
  if (!channel) return { ok: false, error: 'Channel not found in this server' };
  if (!isVoiceChannel(channel)) return { ok: false, error: 'Selected channel is not a voice channel' };
  const me = guild.members?.me || guild.members?.cache?.get?.(client.user?.id) || client.user?.id;
  if (!canJoin(channel, me)) return { ok: false, error: 'Missing permission to view or join this channel' };
  const limit = Number(channel.userLimit || 0);
  const current = channel.members?.size || 0;
  const alreadyIn = guild.voiceStates?.cache?.get?.(client.user?.id)?.channelId === channelId;
  const needsFreePlace = limit > 0 && !alreadyIn && !canExceedRoomLimit(channel, me);
  if (!ignoreCapacity && needsFreePlace && current >= limit) return { ok: false, error: 'Voice channel is full' };
  return { ok: true, guild, channel, alreadyIn, needsFreePlace };
}
/**
 * Gives every account one of these rooms at random, and every room about as many
 * accounts. An account only gets a room that it can enter and that has a place
 * for it; otherwise its entry says why it has none.
 */
function spreadOverRooms(accounts, guildId, channelIds) {
  const given = new Map(channelIds.map((channelId) => [channelId, 0]));
  const inside = new Map(channelIds.map((channelId) => [channelId, 0])); // people there now, and accounts that will come
  const waiting = accounts.map((name) => {
    const client = getClient(name);
    if (!client) return { name, rooms: [], error: 'Account is not connected' };
    const targets = channelIds.map((channelId) => ({ channelId, ...validateTarget(client, guildId, channelId, { ignoreCapacity: true }) }));
    const rooms = targets.filter((target) => target.ok);
    for (const { channelId, channel } of rooms) inside.set(channelId, Math.max(inside.get(channelId), channel.members?.size || 0));
    return { name, rooms, error: targets.find((target) => !target.ok)?.error, order: Math.random() };
  });
  // The accounts that can enter the fewest rooms choose first.
  waiting.sort((a, b) => a.rooms.length - b.rooms.length || a.order - b.order);
  return new Map(waiting.map(({ name, rooms, error }) => {
    const free = rooms.filter(({ channelId, channel, needsFreePlace }) => !needsFreePlace || inside.get(channelId) < Number(channel.userLimit));
    if (!free.length) return [name, { error: rooms.length ? 'Voice channel is full' : error }];
    const fewest = Math.min(...free.map(({ channelId }) => given.get(channelId)));
    const choices = free.filter(({ channelId }) => given.get(channelId) === fewest);
    const { channelId, alreadyIn } = choices[Math.floor(Math.random() * choices.length)];
    given.set(channelId, fewest + 1);
    if (!alreadyIn) inside.set(channelId, inside.get(channelId) + 1);
    return [name, { channelId }];
  }));
}
// How full a room is changes from minute to minute, so it cannot disqualify a
// rotation: a full room is skipped by the move itself when its turn comes.
function validateRotationTargetsForAccounts(accounts, guildId, channelIds) {
  const failures = [];
  for (const name of accounts) {
    const client = getClient(name);
    if (!client) {
      failures.push({ name, ok: false, error: 'Account is not connected' });
      continue;
    }
    for (const channelId of channelIds) {
      const target = validateTarget(client, String(guildId), String(channelId), { ignoreCapacity: true });
      if (!target.ok) failures.push({ name, channelId: String(channelId), ok: false, error: target.error });
    }
  }
  return failures;
}
function validateMediaTarget(client, guildId, channelId) {
  const target = validateTarget(client, guildId, channelId);
  if (!target.ok) return target;
  const me = target.guild.members?.me || target.guild.members?.cache?.get?.(client.user?.id) || client.user?.id;
  const permissions = target.channel?.permissionsFor?.(me);
  if (permissions?.has?.('STREAM') === false) return { ok: false, error: 'Missing Stream permission for Camera or Screen Share in this voice channel' };
  return target;
}
function readGatewayVoiceState(client, guildId) {
  const guildStates = client?.guilds?.cache?.get?.(guildId)?.voiceStates?.cache;
  const state = guildStates?.get?.(client.user?.id)
    || client?.voiceStates?.cache?.get?.(client.user?.id);
  // Discord's own voice states decide. A library connection can outlive the
  // room (a new Gateway session drops the account without any event), so it is
  // only consulted when this server has no voice-state cache at all.
  const connection = typeof guildStates?.get === 'function' ? null : client?.voice?.connection;
  const connectedGuildId = connection?.channel?.guild?.id || connection?.channel?.guildId;
  const fallback = connection?.channel?.id && (!guildId || String(connectedGuildId) === String(guildId)) ? {
    channelId: connection.channel.id,
    selfMute: !!(connection.voice?.selfMute ?? connection.voice?.self_mute),
    selfDeaf: !!(connection.voice?.selfDeaf ?? connection.voice?.self_deaf),
    selfVideo: !!(connection.voice?.selfVideo ?? connection.voice?.self_video),
    selfStream: !!(connection.voice?.streaming ?? connection.voice?.selfStream ?? connection.voice?.self_stream),
    guildId: connectedGuildId || guildId,
  } : null;
  if (!state || String(state.guild?.id || state.guildId || guildId) !== String(guildId)) return fallback ? { ...fallback, ...normalizeExclusiveVoiceState(fallback) } : fallback;
  const observed = {
    guildId: state.guild?.id || state.guildId || guildId,
    channelId: state.channelId ?? state.channel_id ?? null,
    selfMute: !!(state.selfMute ?? state.self_mute),
    selfDeaf: !!(state.selfDeaf ?? state.self_deaf),
    selfVideo: !!(state.selfVideo ?? state.self_video),
    selfStream: !!(state.streaming ?? state.selfStream ?? state.self_stream),
  };
  return { ...observed, ...normalizeExclusiveVoiceState(observed) };
}
function readCachedGatewayVoiceState(client, guildId) {
  return client?.guilds?.cache?.get?.(guildId)?.voiceStates?.cache?.get?.(client.user?.id)
    || client?.voiceStates?.cache?.get?.(client.user?.id)
    || null;
}
// A Discord user is in at most one voice room, in whichever server that is.
function currentVoiceRoom(client) {
  const userId = client?.user?.id;
  if (!userId) return null;
  for (const guild of client.guilds?.cache?.values?.() || []) {
    if (!guild.voiceStates?.cache?.get?.(userId)?.channelId) continue;
    const state = readGatewayVoiceState(client, guild.id);
    if (state?.channelId) return { ...state, guildId: String(guild.id), channelId: String(state.channelId) };
  }
  return null;
}
// Like readGatewayVoiceState(), but tells "not in a room" (channelId: null) from
// "cannot tell yet" (null: Gateway reconnecting or the server is not loaded).
function confirmedVoiceState(client, guildId) {
  const state = readGatewayVoiceState(client, guildId);
  if (state) return state;
  const ready = client?.ws?.status === 0 || client?.isReady?.();
  const known = typeof client?.guilds?.cache?.get?.(guildId)?.voiceStates?.cache?.get === 'function';
  return ready && known ? { guildId, channelId: null } : null;
}
function getVoiceGuildCatalog(name, entry) {
  const cached = voiceGuildCatalogCache.get(name);
  if (cached && Date.now() - cached.builtAt < VOICE_GUILD_CATALOG_TTL_MS) return cached.guilds;
  const client = entry?.client;
  const guilds = [];
  if (client?.guilds?.cache) {
    for (const guild of client.guilds.cache.values()) {
      const me = guild.members?.me || client.user?.id;
      const voiceChannels = [...(guild.channels?.cache?.values?.() || [])]
        .filter((channel) => isVoiceChannel(channel) && canJoin(channel, me))
        .map((channel) => ({
          id: channel.id,
          name: channel.name,
          userLimit: Number(channel.userLimit || 0),
          members: channel.members?.size || 0,
          bitrate: Math.round(Number(channel.bitrate || 64000) / 1000),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (voiceChannels.length) guilds.push({ account: name, guildId: guild.id, guildName: guild.name, guildIcon: guild.iconURL?.({ size: 64 }) || null, voiceChannels });
    }
  }
  voiceGuildCatalogCache.set(name, { builtAt: Date.now(), guilds });
  while (voiceGuildCatalogCache.size > 500) voiceGuildCatalogCache.delete(voiceGuildCatalogCache.keys().next().value);
  return guilds;
}
function buildVoiceGuildCatalog(requested = '') {
  const entries = requested ? [[requested, clients.get(requested)]] : [...clients.entries()];
  return entries.flatMap(([name, entry]) => getVoiceGuildCatalog(name, entry));
}
function buildPlayingChannelCatalog(selectedGuild = '') {
  const key = selectedGuild || '*';
  const cached = playingChannelCatalogCache.get(key);
  if (cached && Date.now() - cached.builtAt < 60000) return cached.value;
  const channels = new Map();
  const guilds = new Map();
  for (const [account, entry] of clients.entries()) {
    if (!entry?.client) continue;
    for (const guild of entry.client.guilds?.cache?.values?.() || []) {
      if (selectedGuild && String(guild.id) !== selectedGuild) continue;
      let hasAccessibleText = false;
      for (const channel of guild.channels?.cache?.values?.() || []) {
        const isText = channel?.isText?.() || [0, 5, 10, 11, 12, 15].includes(Number(channel?.type));
        if (!isText || !channel.id || channel.isThread?.()) continue;
        const permissions = channel.permissionsFor?.(entry.client.user?.id);
        if (permissions?.has?.('VIEW_CHANNEL') === false || permissions?.has?.('READ_MESSAGE_HISTORY') === false) continue;
        hasAccessibleText = true;
        if (!selectedGuild) continue;
        const id = String(channel.id);
        if (!channels.has(id)) channels.set(id, { id, name: channel.name || id, guildId: guild.id, guildName: guild.name, accounts: [] });
        channels.get(id).accounts.push(account);
      }
      if (hasAccessibleText) guilds.set(guild.id, { id: guild.id, name: guild.name });
    }
  }
  const list = [...channels.values()].sort((a, b) => a.name.localeCompare(b.name));
  const value = { channels: list, guilds: [...guilds.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  playingChannelCatalogCache.set(key, { builtAt: Date.now(), value });
  while (playingChannelCatalogCache.size > 128) playingChannelCatalogCache.delete(playingChannelCatalogCache.keys().next().value);
  return value;
}
// Where `on` brings an account that `off` took out of its room.
function roomAfterOff(client) {
  const room = roomsBeforeOff.get(String(client?.user?.id || ''));
  if (!room) return null;
  const guild = client.guilds?.cache?.get?.(room.guildId);
  return { guildId: room.guildId, guildName: guild?.name || room.guildId, channelId: room.channelId, channelName: guild?.channels?.cache?.get?.(room.channelId)?.name || room.channelId };
}
// The simulated device and proxy of an account, read without creating either: the
// same record the login uses, so the page shows what Discord is shown.
function accountDeviceOf(name) {
  try { return humanSuite.describeAccount(name) || null; }
  catch (error) { console.warn('[devices] unable to read the device of', name, error.message); return null; }
}
function buildClientSnapshots() {
  normalizeConnectedAccountNames();
  const sessionByName = new Map([...voiceSessions.values()].map((session) => [session.name, session]));
  const snapshots = [...clients.entries()].map(([name, entry]) => {
    const user = entry.client?.user;
    const savedVoiceCandidate = sessionByName.get(name) || null;
    const actualVoiceCandidate = currentVoiceRoom(entry.client);
    const pendingLeave = [...pendingVoiceLeaves.values()].find((item) => item.name === name);
    const pendingLeaveStillTargetsRoom = !!pendingLeave && (
      (actualVoiceCandidate && String(actualVoiceCandidate.guildId) === pendingLeave.guildId && String(actualVoiceCandidate.channelId) === pendingLeave.channelId)
      || (!actualVoiceCandidate && savedVoiceCandidate && String(savedVoiceCandidate.guildId) === pendingLeave.guildId && String(savedVoiceCandidate.channelId) === pendingLeave.channelId)
    );
    const savedVoice = pendingLeaveStillTargetsRoom ? null : savedVoiceCandidate;
    const actualVoice = pendingLeaveStillTargetsRoom ? null : actualVoiceCandidate;
    // While this app is moving the account it is briefly outside any room.
    const savedGuildVoice = savedVoice && entry.client && !pendingRoomMoves.has(name) ? confirmedVoiceState(entry.client, savedVoice.guildId) : null;
    // A cached VoiceState with channelId=null is authoritative: do not display
    // the last persisted room as though the account were still connected.
    // If the account joined another guild, prefer that active state instead.
    const voice = actualVoice
      ? { ...(savedVoice || {}), ...actualVoice, name }
      : savedVoice && savedGuildVoice && !savedGuildVoice.channelId ? null : savedVoice;
    const guild = voice && entry.client ? entry.client.guilds?.cache?.get?.(voice.guildId) : null;
    const member = guild?.members?.cache?.get?.(user?.id);
    const channel = voice ? guild?.channels?.cache?.get?.(voice.channelId) : null;
    return {
      name,
      username: user?.tag || user?.username || name,
      displayName: user?.globalName || user?.username || name,
      nickname: member?.displayName || user?.globalName || user?.username || name,
      id: user?.id || null,
      avatar: user?.displayAvatarURL?.({ size: 128 }) || null,
      status: user?.presence?.status || 'online',
      health: accountHealth(name, entry),
      voice: voice ? { guildId: voice.guildId, guildName: guild?.name || voice.guildId, guildIcon: guild?.iconURL?.({ size: 64 }) || null, channelId: voice.channelId, channelName: channel?.name || voice.channelId, selfMute: !!voice.selfMute, selfDeaf: !!voice.selfDeaf, selfVideo: !!voice.selfVideo, selfStream: !!voice.selfStream } : null,
      off: voice ? null : roomAfterOff(entry.client),
      texts: profileTextsOf(entry.client),
      serverTexts: serverTextsOf(entry.client),
      serverBio: hasServerBio(entry.client),
      device: accountDeviceOf(name),
    };
  });
  const connectedNames = new Set(snapshots.map((item) => item.name.toLocaleLowerCase()));
  for (const [name, { savedAt }] of savedAccountRecords) {
    if (connectedNames.has(name.toLocaleLowerCase())) continue;
    const failure = failedAccountRecords.get(name);
    snapshots.push({
      name, username: name, displayName: name, nickname: name, id: null, avatar: null,
      status: 'offline',
      device: accountDeviceOf(name),
      health: { name, state: 'degraded', credentialState: failure?.status || null, gatewayStatus: null, username: name, lastError: failure?.error || 'Not connected; saved account retained.', lastLoginAt: savedAt, lastAttemptAt: failure?.lastAttemptAt || null, retryAt: loginLimitLeftMs(name) ? failure.retryAt : null },
      voice: null,
    });
  }
  return snapshots;
}
function buildVoiceSessionSnapshots() {
  const sessions = [];
  const sessionsByName = new Map();
  for (const session of voiceSessions.values()) {
    if (!sessionsByName.has(session.name)) sessionsByName.set(session.name, []);
    sessionsByName.get(session.name).push(session);
  }
  for (const [name, entry] of clients.entries()) {
    if (!entry?.client) continue;
    for (const session of (sessionsByName.get(name) || [])) {
      const ready = entry.client?.ws?.status === 0 || entry.client?.isReady?.();
      const actual = ready ? confirmedVoiceState(entry.client, session.guildId) : null;
      // Reading must not change anything: reconciliation removes stale sessions.
      if (actual && !actual.channelId && !pendingRoomMoves.has(name)) continue;
      const guild = entry.client.guilds?.cache?.get?.(session.guildId);
      const channel = guild?.channels?.cache?.get?.(actual?.channelId || session.channelId);
      sessions.push({ ...session, ...(actual || {}), channelId: actual?.channelId || session.channelId, guildName: guild?.name || session.guildId, channelName: channel?.name || actual?.channelId || session.channelId, guildIcon: guild?.iconURL?.({ size: 64 }) || null, memberCount: channel?.members?.size || 0 });
    }
  }
  return sessions;
}
function projectGatewayVoiceState(client, oldState, newState) {
  const ownId = client?.user?.id;
  const userId = newState?.id || newState?.userId || newState?.member?.id || newState?.user?.id || oldState?.id || oldState?.userId || oldState?.member?.id;
  if (!ownId || String(userId || '') !== String(ownId)) return null;
  const guildId = String(newState?.guild?.id || newState?.guildId || oldState?.guild?.id || oldState?.guildId || '');
  if (!guildId) return null;
  return {
    guildId,
    channelId: newState?.channelId ? String(newState.channelId) : null,
    selfMute: newState?.selfMute ?? newState?.self_mute,
    selfDeaf: newState?.selfDeaf ?? newState?.self_deaf,
    selfVideo: newState?.selfVideo ?? newState?.self_video,
    selfStream: newState?.streaming ?? newState?.selfStream ?? newState?.self_stream,
  };
}
function scheduleVoiceStateConfirmation(name, entry, guildId) {
  const key = sessionKey(name, guildId);
  clearTimeout(pendingVoiceStateChecks.get(key));
  const timer = setTimeout(() => {
    pendingVoiceStateChecks.delete(key);
    if (clients.get(name) !== entry) return;
    // Our own moves and media starts leave and re-enter rooms on purpose, and an
    // account that lost its place that way is on its way back; look again afterwards.
    if (pendingRoomMoves.has(name) || voiceRestoreTimers.has(name) || mediaStartQueues.has(name)) { scheduleVoiceStateConfirmation(name, entry, guildId); return; }
    const ready = entry.client?.ws?.status === 0 || entry.client?.isReady?.();
    if (!ready) return;
    const cached = readCachedGatewayVoiceState(entry.client, guildId);
    if (cached?.channelId) {
      upsertSession(name, guildId, cached.channelId, {
        selfMute: cached.selfMute ?? cached.self_mute,
        selfDeaf: cached.selfDeaf ?? cached.self_deaf,
        selfVideo: cached.selfVideo ?? cached.self_video,
        selfStream: cached.streaming ?? cached.selfStream ?? cached.self_stream,
        deferPersist: true,
      });
    } else if (voiceSessions.has(key)) {
      // The account was taken out of the room, so its media has nowhere to go.
      stopSyntheticStream(name, { silent: true });
      removeSessionsForAccount(name, guildId, { deferPersist: true });
    }
  }, 1500);
  timer.unref?.();
  pendingVoiceStateChecks.set(key, timer);
}
function handleGatewayVoiceState(name, entry, oldState, newState) {
  const client = entry?.client;
  const observed = projectGatewayVoiceState(client, oldState, newState);
  if (!observed) return;
  const { guildId, channelId } = observed;
  const key = sessionKey(name, guildId);
  if (!channelId) {
    handleTimedRoomDeparture(name, entry, guildId, null, oldState?.channelId).catch((error) => console.warn('[time-command] departure handling failed:', redact(error?.message || error)));
    scheduleVoiceStateConfirmation(name, entry, guildId);
    return;
  }
  clearTimeout(pendingVoiceStateChecks.get(key));
  pendingVoiceStateChecks.delete(key);
  const previous = voiceSessions.get(key);
  const active = syntheticStreams.get(name);
  const mediaKind = wantedMediaKind(name);
  if (previous?.channelId && previous.channelId !== channelId && mediaKind) {
    // Someone moved the account meanwhile. Close the old transport locally: its
    // goodbye messages name the old room and would pull the account back (or out
    // of voice). Then bring the media up again in the new room.
    stopSyntheticStream(name, { silent: true });
    scheduleMediaRecovery(name, {
      guildId, channelId, mediaKind,
      desiredState: { selfMute: observed.selfMute === true, selfDeaf: false, ...mediaFlags(mediaKind) },
    }, 'account was moved to another room');
  }
  const state = {
    selfMute: observed.selfMute,
    selfDeaf: observed.selfDeaf,
    selfVideo: active?.mediaKind === 'camera' ? true : observed.selfVideo,
    selfStream: active?.mediaKind === 'go-live' ? true : observed.selfStream,
    deferPersist: true,
  };
  const normalized = normalizeExclusiveVoiceState(state);
  const changed = !previous || previous.channelId !== channelId
    || previous.selfMute !== normalized.selfMute || previous.selfDeaf !== normalized.selfDeaf
    || previous.selfVideo !== normalized.selfVideo || previous.selfStream !== normalized.selfStream;
  if (changed) upsertSession(name, guildId, channelId, state);
  if (previous?.channelId && String(previous.channelId) !== String(channelId)) {
    handleTimedRoomDeparture(name, entry, guildId, channelId, previous.channelId).catch((error) => console.warn('[time-command] departure handling failed:', redact(error?.message || error)));
  }
}
function syncInitialGatewayVoiceState(name, entry) {
  const client = entry?.client;
  const userId = client?.user?.id;
  if (!userId || (client?.ws?.status !== 0 && !client?.isReady?.())) return;
  for (const guild of client.guilds?.cache?.values?.() || []) {
    const state = guild.voiceStates?.cache?.get?.(userId);
    if (!state?.channelId) continue;
    handleGatewayVoiceState(name, entry, null, {
      id: state.id || state.userId || userId,
      guild: state.guild || guild,
      guildId: state.guildId || guild.id,
      channelId: state.channelId,
      selfMute: state.selfMute ?? state.self_mute,
      selfDeaf: state.selfDeaf ?? state.self_deaf,
      selfVideo: state.selfVideo ?? state.self_video,
      streaming: state.streaming ?? state.selfStream ?? state.self_stream,
    });
  }
}
function watchGuildCatalogEvents(name, entry) {
  const client = entry?.client;
  if (!client?.on || client.__voiceStudioCatalogHandlersInstalled) return;
  client.__voiceStudioCatalogHandlersInstalled = true;
  const changed = (guildOrChannel) => {
    const accountName = typeof name === 'function' ? name() : name;
    if (clients.get(accountName) !== entry) return;
    const guildId = guildOrChannel?.guild?.id || guildOrChannel?.guildId || guildOrChannel?.id || null;
    invalidateVoiceGuildCatalog(accountName);
    scheduleCatalogEvent(guildId, accountName);
  };
  for (const event of ['guildCreate', 'guildDelete', 'guildUpdate', 'channelCreate', 'channelDelete', 'channelUpdate', 'roleCreate', 'roleDelete', 'roleUpdate']) {
    client.on(event, (...args) => changed(args[1] || args[0]));
  }
  const accountName = () => { const current = typeof name === 'function' ? name() : name; return clients.get(current) === entry ? current : null; };
  const joined = (guild) => { if (accountName()) confirmWaitingJoin(accountName(), guild).catch((error) => console.warn('[join] late confirmation failed:', redact(error?.message || error))); };
  client.on('guildCreate', joined);
  // Servers joined while the account was offline arrive with the new session.
  client.on('shardReady', () => joined(client.guilds?.cache?.get?.(joinOf(accountName())?.guild?.id)));
  client.on('guildMemberUpdate', (oldMember, newMember) => {
    if (String(newMember?.id || oldMember?.id || '') !== String(client.user?.id || '')) return;
    changed(newMember || oldMember);
    if (accountName()) updateMembershipNeeds(accountName(), (newMember || oldMember).guild);
  });
}
function refreshCachedVoiceRoomCounts(name, client, oldState, newState) {
  const guildId = String(newState?.guild?.id || newState?.guildId || oldState?.guild?.id || oldState?.guildId || '');
  const cached = voiceGuildCatalogCache.get(name);
  const guild = guildId ? client?.guilds?.cache?.get?.(guildId) : null;
  if (!guildId || !cached || !guild) return;
  let changed = false;
  const channelIds = new Set([oldState?.channelId, newState?.channelId].filter(Boolean).map(String));
  for (const group of cached.guilds) {
    if (String(group.guildId) !== guildId) continue;
    for (const item of group.voiceChannels) {
      if (!channelIds.has(String(item.id))) continue;
      const count = guild.channels?.cache?.get?.(item.id)?.members?.size || 0;
      if (item.members !== count) { item.members = count; changed = true; }
    }
  }
  if (changed) scheduleCatalogEvent(guildId, name);
}
async function confirmLiveMediaTarget(client, guildId, channelId, delayMs = 120) {
  const read = () => {
    const rawTarget = validateMediaTarget(client, guildId, channelId);
    const target = {
      ok: rawTarget.ok,
      error: rawTarget.error || null,
      guildId: rawTarget.guild?.id ?? String(guildId),
      channelId: rawTarget.channel?.id ?? String(channelId),
      channelType: rawTarget.channel?.type ?? null,
      channelName: rawTarget.channel?.name ?? null,
      userLimit: rawTarget.channel?.userLimit ?? null,
      memberCount: rawTarget.channel?.members?.size ?? null,
    };
    const state = readGatewayVoiceState(client, guildId);
    const connectionChannelId = voiceConnectionChannelId(client?.voice?.connection);
    // The cached Guild voice state can briefly lag behind the authoritative
    // VoiceConnection during reconnects and media handshakes. Accept the live
    // connection when it is already on the requested channel.
    const matches = rawTarget.ok && (
      (state?.channelId != null && String(state.channelId) === String(channelId))
      || String(connectionChannelId || '') === String(channelId)
    );
    return { target, state, matches };
  };
  let first = read();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (first.matches) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const second = read();
      if (second.matches) return { ok: true, guildId: String(guildId), channelId: String(channelId), first, second };
      first = second;
    } else if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      first = read();
    }
  }
  const error = !first.target?.ok
    ? `Live voice target is unavailable: ${first.target?.error || 'channel validation failed'}`
    : `Voice state mismatch for channel ${channelId}: gateway=${first.state?.channelId || 'none'}, connection=${voiceConnectionChannelId(client?.voice?.connection) || 'none'}`;
  return { ok: false, error, first };
}
function upsertSession(name, guildId, channelId, opts = {}) {
  const previous = voiceSessions.get(sessionKey(name, guildId));
  const flags = normalizeExclusiveVoiceState({
    selfMute: opts.selfMute !== undefined ? opts.selfMute : previous?.selfMute,
    selfDeaf: opts.selfDeaf !== undefined ? opts.selfDeaf : previous?.selfDeaf,
    selfVideo: opts.selfVideo !== undefined ? opts.selfVideo : previous?.selfVideo,
    selfStream: opts.selfStream !== undefined ? opts.selfStream : previous?.selfStream,
  });
  voiceSessions.set(sessionKey(name, guildId), {
    name, guildId, channelId,
    ...flags,
    joinedAt: previous?.joinedAt || Date.now(), updatedAt: Date.now(),
  });
  forgetRoomBeforeOff(name, guildId);
  if (opts.deferPersist) scheduleSessionPersistence();
  else persistSessions();
  emitLive('session.updated', { session: voiceSessions.get(sessionKey(name, guildId)) });
}
function removeSessionsForAccount(name, guildId, opts = {}) {
  if (guildId) voiceSessions.delete(sessionKey(name, guildId));
  else for (const key of voiceSessions.keys()) if (keyBelongsToAccount(key, name)) voiceSessions.delete(key);
  if (opts.deferPersist) scheduleSessionPersistence();
  else persistSessions();
  emitLive('session.removed', { name, guildId });
}
function reconcileVoiceSessions() {
  for (const [name, entry] of clients.entries()) {
    const client = entry?.client;
    // An account that is changing rooms, or waiting to be brought back into its
    // room, settles its own session.
    if (!client || pendingRoomMoves.has(name) || accountOperations.has(operationKey(name)) || voiceRestoreTimers.has(name)) continue;
    if (client.ws?.status !== 0 && !client.isReady?.()) continue;
    for (const session of [...voiceSessions.values()].filter((item) => item.name === name)) {
      const actual = readGatewayVoiceState(client, session.guildId);
      if (!actual?.channelId) {
        stopSyntheticStream(name, { silent: true });
        // The account may have been dragged/kicked by another user. Remove
        // only the stale session; an active room rotation must keep ownership
        // so its next tick can join the account to the next configured room.
        removeSessionsForAccount(name, session.guildId);
        continue;
      }
      const active = syntheticStreams.get(name);
      const observed = { ...actual, selfVideo: active?.mediaKind === 'camera' ? true : actual.selfVideo, selfStream: active?.mediaKind === 'go-live' ? true : actual.selfStream };
      const changed = observed.channelId !== session.channelId || observed.selfMute !== !!session.selfMute || observed.selfDeaf !== !!session.selfDeaf || observed.selfVideo !== !!session.selfVideo || observed.selfStream !== !!session.selfStream;
      if (changed) {
        if (observed.channelId !== session.channelId) stopSyntheticStream(name, { silent: true });
        upsertSession(name, session.guildId, observed.channelId, observed);
      }
    }
  }
}
// Being in a voice room is a Gateway matter: OP4 puts the account there and
// Discord's own voice-state event confirms it. A voice socket is only needed to
// send media, so none is opened here. Since March 2026 Discord closes the socket
// of any client without DAVE encryption (close code 4017) in every room except
// Stage, which made each join wait for a timeout before it counted as done.
function enterVoiceRoom(client, guildId, channelId, flags = {}, timeoutMs = 6000) {
  return sendVoiceOpConfirmed(client, guildId, channelId, {
    selfMute: !!flags.selfMute, selfDeaf: !!flags.selfDeaf, selfVideo: false, selfStream: false,
    // Discord may leave out media flags that are off.
    confirmOmittedFalseFlags: ['selfVideo', 'selfStream'],
  }, timeoutMs);
}
// byHand: the user asked for this move, so it does not wait for a camera or Go
// Live that is still connecting. Scheduled moves do.
async function moveAccount(name, guildId, channelId, opts = {}) {
  beginRoomMove(name);
  const allowMedia = opts.byHand ? goAheadOfMediaStart(name) : () => wantedMediaKind(name);
  try {
    return await withAccountLock(name, async () => {
      const mediaKind = allowMedia();
      const result = await moveAccountLocked(name, guildId, channelId, opts);
      startMediaAfterMove(name, opts.keepVoiceFlags ? mediaKind : null);
      return result;
    });
  } finally { endRoomMove(name); }
}
// A camera or Go Live ends with a room change. It starts again in the room where the
// account is now, also when that is still the old one: what its state cycle shows at
// the moment, or without a cycle what it had before.
function startMediaAfterMove(name, previousKind) {
  const room = currentVoiceRoom(getClient(name));
  if (!room || syntheticStreams.has(name) || pendingMediaRestarts.has(name)) return;
  const cycle = activeStateCycleForAccount(name, room.guildId);
  const state = (cycle && stateCycleStateForAccount(cycle, name)) || { selfMute: room.selfMute === true, selfDeaf: false, ...mediaFlags(previousKind) };
  const mediaKind = state.selfStream === true ? 'go-live' : state.selfVideo === true ? 'camera' : null;
  if (mediaKind) scheduleMediaRecovery(name, { guildId: room.guildId, channelId: room.channelId, mediaKind, desiredState: state }, 'the account changed its room');
}
async function moveAccountLocked(name, guildId, channelId, opts = {}) {
  const client = getClient(name);
  if (!client) return { name, ok: false, error: 'Account is not connected' };
  const cancelled = () => typeof opts.isCurrent === 'function' && !opts.isCurrent();
  if (cancelled()) return { name, ok: false, stale: true, error: 'Voice move was stopped before it started' };
  // While the Gateway reconnects, cached voice states are leftovers: they cannot
  // prove that the account is in a room, and OP4 cannot be sent.
  const shardStatus = getGatewayShard(client)?.status;
  if (shardStatus !== undefined && shardStatus !== 0) return { name, ok: false, error: `Gateway not ready (status=${shardStatus})`, channelId };
  const operation = beginAccountOperation(name, guildId, opts.operationType || 'move');
  const superseded = () => !operationIsCurrent(operation) || cancelled();
  const staleResult = { name, ok: false, stale: true, error: 'Voice move was superseded by a newer request' };
  try {
    const target = validateTarget(client, guildId, channelId);
    if (!target.ok) return { name, ok: false, error: target.error };
    const key = sessionKey(name, guildId);
    const queuedLeave = pendingVoiceLeaves.get(key);
    const cancelQueuedLeaveAfterConfirmedMove = () => {
      if (!queuedLeave || pendingVoiceLeaves.get(key) !== queuedLeave || !clearPendingVoiceLeave(name, guildId)) return;
      logMediaEvent('info', 'voice.leave_cancelled_by_room_move', { account: name, guildId, queuedChannelId: queuedLeave.channelId, targetChannelId: String(channelId) });
    };
    const saved = voiceSessions.get(key);
    const observed = readGatewayVoiceState(client, guildId);
    const previousRoom = observed?.channelId ? { ...observed, guildId: String(guildId), channelId: String(observed.channelId) } : currentVoiceRoom(client);
    const cycle = activeStateCycleForAccount(name, guildId);
    const cycleState = cycle ? stateCycleStateForAccount(cycle, name) : null;
    // Moving rooms is deliberately a voice-membership operation only; see
    // startMediaAfterMove() for the camera and Go Live.
    // keepVoiceFlags: only the room changes, never the mute/deafen the account
    // has at this moment. Outside a room the running cycle knows best.
    const known = previousRoom || (opts.keepVoiceFlags ? cycleState : null) || saved || {};
    const desired = voiceRecoveryState(opts.keepVoiceFlags && (previousRoom || cycleState)
      ? { selfMute: known.selfMute, selfDeaf: known.selfDeaf }
      : { selfMute: opts.selfMute ?? known.selfMute, selfDeaf: opts.selfDeaf ?? known.selfDeaf });
    if (String(observed?.channelId || '') === String(channelId)) {
      cancelQueuedLeaveAfterConfirmedMove();
      const active = syntheticStreams.get(name);
      const live = !!active && mediaTransportReadyForTarget(name, guildId, channelId, active.mediaKind, active, client);
      const flagsMatch = desired.selfMute === !!observed.selfMute && desired.selfDeaf === !!observed.selfDeaf;
      if (live || flagsMatch) {
        if (!saved) upsertSession(name, guildId, channelId, observed);
        return { name, ok: true, alreadyIn: true, channelId };
      }
      const applied = await enterVoiceRoom(client, guildId, channelId, desired, 4000);
      if (superseded()) return staleResult;
      if (!applied.ok) return { name, ok: false, alreadyIn: true, channelId, error: `The account is in the room, but Discord did not confirm mute/deafen: ${applied.error}` };
      upsertSession(name, guildId, channelId, desired);
      return { name, ok: true, alreadyIn: true, stateUpdated: true, channelId };
    }
    // A room change invalidates pending retries too, including when a failed
    // media start left no active Streamer object behind. Everything is closed
    // locally: another OP4 here would race the one that moves the account.
    stopSyntheticStream(name, { silent: true });
    disconnectPrimaryVoiceLocally(client);
    let result = await enterVoiceRoom(client, guildId, channelId, desired);
    if (superseded()) return staleResult;
    const fromOtherServer = previousRoom && previousRoom.guildId !== String(guildId);
    if (!result.ok && fromOtherServer && getGatewayShard(client)?.status === 0) {
      // A direct jump between servers can be dropped. Leave first, then join.
      const left = await sendVoiceOpConfirmed(client, previousRoom.guildId, null, {}, 3000);
      if (superseded()) return staleResult;
      if (left.ok) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (superseded()) return staleResult;
        result = await enterVoiceRoom(client, guildId, channelId, desired);
        if (superseded()) return staleResult;
        // Do not leave the account outside every room because the new one failed.
        if (!result.ok && !currentVoiceRoom(client)) await enterVoiceRoom(client, previousRoom.guildId, previousRoom.channelId, previousRoom, 3000);
      }
    }
    if (!result.ok) {
      logMediaEvent('warn', 'voice.room_move_unconfirmed', { account: name, guildId, channelId, observedChannelId: currentVoiceRoom(client)?.channelId || null, error: result.error });
      if (membershipNeeds(target.guild)) return { name, ok: false, error: 'لم يكمل الحساب انضمامه إلى السيرفر. افتح السيرفر بهذا الحساب في تطبيق Discord ووافق على القوانين.', channelId };
      return { name, ok: false, error: result.error, channelId };
    }
    cancelQueuedLeaveAfterConfirmedMove();
    // One voice room per account across Discord: forget rooms in other servers.
    for (const other of [...voiceSessions.values()]) {
      if (other.name === name && String(other.guildId) !== String(guildId)) removeSessionsForAccount(name, other.guildId);
    }
    upsertSession(name, guildId, channelId, desired);
    return { name, ok: true, error: null, channelId };
  } finally {
    endAccountOperation(operation);
  }
}
function scheduleVoiceRestore(name, reason, attempt, mediaKind) {
  const entry = clients.get(name);
  clearTimeout(voiceRestoreTimers.get(name));
  const timer = setTimeout(() => {
    voiceRestoreTimers.delete(name);
    restoreSavedVoiceRoom(entry, reason, attempt + 1, mediaKind).catch((error) => logMediaEvent('warn', 'voice.restore.failed', { account: name, error: error?.message || String(error) }));
  }, VOICE_RESTORE_RETRY_DELAYS_MS[attempt]);
  timer.unref?.();
  voiceRestoreTimers.set(name, timer);
}
// The only way back into a saved room: used after login, whenever Discord starts
// a new Gateway session, which drops the account from its room silently, and when
// the account lost its place while its camera or Go Live started. mediaKind: what
// it had on there, if that is known already.
async function restoreSavedVoiceRoom(entry, reason, attempt = 0, mediaKind = null) {
  const client = entry?.client;
  const accountName = () => [...clients.entries()].find(([, value]) => value === entry)?.[0] || null;
  const name = accountName();
  if (!name || !client?.user?.id || currentVoiceRoom(client)) return null;
  const session = [...voiceSessions.values()].filter((item) => item.name === name && item.channelId).at(-1);
  if (!session) return null;
  const { guildId, channelId } = session;
  const key = sessionKey(name, guildId);
  const stillWanted = () => clients.get(name) === entry
    && String(voiceSessions.get(key)?.channelId || '') === String(channelId) && !pendingVoiceLeaves.has(key);
  if (!stillWanted()) return null;
  const wantedKind = wantedMediaKind(name) || mediaKind || (session.selfStream ? 'go-live' : session.selfVideo ? 'camera' : null);
  clearTimeout(voiceRestoreTimers.get(name));
  voiceRestoreTimers.delete(name);
  // One move for all tries: between two of them the account is outside on purpose too.
  beginRoomMove(name);
  const result = await withResultRetry(() => moveAccount(name, guildId, channelId, {
    selfMute: !!session.selfMute, selfDeaf: !!session.selfDeaf, operationType: 'restore', isCurrent: stillWanted,
  })).finally(() => endRoomMove(name));
  if (result.ok) {
    logMediaEvent('info', 'voice.restore.ready', { account: name, guildId, channelId, reason, attempt });
    if (wantedKind && !pendingMediaRestarts.has(name)) {
      scheduleMediaRecovery(name, { guildId, channelId, mediaKind: wantedKind, desiredState: { selfMute: !!session.selfMute, selfDeaf: false, ...mediaFlags(wantedKind) } }, `the account is back in its room (${reason})`);
    }
    return result;
  }
  logMediaEvent('warn', 'voice.restore.failed', { account: name, guildId, channelId, reason, attempt, error: result.error });
  if (result.stale || !stillWanted() || currentVoiceRoom(client)) return result;
  if (attempt < VOICE_RESTORE_RETRY_DELAYS_MS.length && (retryableError(result) || /full/i.test(String(result.error || '')))) {
    scheduleVoiceRestore(name, reason, attempt, wantedKind);
    return result;
  }
  removeSessionsForAccount(name, guildId);
  emitLive('session.restore.failed', { name, guildId, channelId, error: redact(result.error || 'Voice room could not be restored') });
  return result;
}

function renamePersistedAccount(oldName, newName) {
  if (!oldName || !newName) return false;
  if (oldName === newName) return true;
  const migratedSaved = new Map(savedAccountRecords);
  const migratedFailed = new Map(failedAccountRecords);
  if (!renameAccountRecordMap(migratedSaved, oldName, newName)
    || !renameAccountRecordMap(migratedFailed, oldName, newName)) return false;
  savedAccountRecords = migratedSaved;
  failedAccountRecords.clear();
  for (const [name, record] of migratedFailed) failedAccountRecords.set(name, record);
  if (timedRoomOverride?.accounts.includes(oldName)) {
    timedRoomOverride.accounts = timedRoomOverride.accounts.map((account) => account === oldName ? newName : account);
    for (const saved of timedRoomOverride.tasks) if (saved.account === oldName) saved.account = newName;
    if (Object.hasOwn(timedRoomOverride.previousRooms, oldName)) {
      timedRoomOverride.previousRooms[newName] = timedRoomOverride.previousRooms[oldName];
      delete timedRoomOverride.previousRooms[oldName];
    }
  }
  for (const [key, session] of [...voiceSessions.entries()]) {
    if (session.name !== oldName) continue;
    voiceSessions.delete(key);
    voiceSessions.set(sessionKey(newName, session.guildId), { ...session, name: newName });
  }
  for (const task of [...rotations.values(), ...stateCycles.values()]) {
    task.accounts = (task.accounts || []).map((account) => account === oldName ? newName : account);
    if (Array.isArray(task.pausedAccounts)) task.pausedAccounts = task.pausedAccounts.map((account) => account === oldName ? newName : account);
    for (const field of TASK_ACCOUNT_FIELDS) {
      if (task[field]?.[oldName] === undefined) continue;
      task[field][newName] = task[field][oldName];
      delete task[field][oldName];
    }
    if (task.accountStatus?.[newName]) task.accountStatus[newName].name = newName;
    for (const result of task.lastResults || []) if (result?.name === oldName) result.name = newName;
  }
  const playing = playingSessions.get(oldName);
  if (playing) {
    playingSessions.delete(oldName);
    // Keep the same object: a scheduled run holds a reference to it.
    playing.account = newName;
    playingSessions.set(newName, playing);
  }
  if (playingSafety.has(oldName)) {
    playingSafety.set(newName, playingSafety.get(oldName));
    playingSafety.delete(oldName);
  }
  profileNitroCache.delete(oldName.toLocaleLowerCase());
  profileNitroCache.delete(newName.toLocaleLowerCase());
  renameInProfileRotations(oldName, newName);
  renameInProfileRun(oldName, newName);
  persistSessions();
  persistAutomationTasks();
  persistPlayingSessions();
  return true;
}
function normalizeConnectedAccountNames() {
  let changed = false;
  for (const [oldName, entry] of [...clients.entries()]) {
    if (!/^account-\d+$/i.test(oldName)) continue;
    const preferredRaw = String(entry.client?.user?.globalName || entry.client?.user?.username || entry.client?.user?.tag || entry.client?.user?.id || '').trim().slice(0, 48);
    const preferred = isReservedAccountName(preferredRaw) ? `${preferredRaw}-acct` : preferredRaw;
    if (!preferred || preferred === oldName || [...clients.keys()].some((name) => name !== oldName && name.toLocaleLowerCase() === preferred.toLocaleLowerCase())) continue;
    // The rename is cosmetic, so wait until nothing is running under the old name.
    if (accountHasWorkInProgress(oldName)) continue;
    if (!renamePersistedAccount(oldName, preferred)) continue;
    humanSuite.renameAccount(oldName, preferred);
    entry.renameTo?.(preferred);
    clearConnectedAccountCache(oldName);
    renameJoinProcess(oldName, preferred);
    clients.delete(oldName);
    clients.set(preferred, entry);
    invalidateVoiceGuildCatalog(preferred);
    emitLive('account.renamed', { oldName, name: preferred });
    changed = true;
  }
  if (changed) persistConnectedAccounts();
  return changed;
}

// The account is already here (or on its way in): retrying cannot help, and the
// credential is not a failed one.
function connectionConflict(message) {
  return Object.assign(new Error(message), { code: 'ACCOUNT_CONNECTION_CONFLICT', status: 409 });
}
async function connectOne(token, name) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('A Discord token is required');
  let finalName = String(name || '').trim().slice(0, 48);
  // The same cleaning as the one that matches saved accounts and refused tokens, so
  // a token pasted between quotes is sent to Discord as the bare value.
  const normalizedToken = normalizeDiscordTokenInput(token);
  if (!normalizedToken) throw new Error('A Discord token is required');
  const tokenConnectionKey = connectionTokenKey(normalizedToken);
  const requestedNameKey = finalName.toLocaleLowerCase();
  const startedAt = Date.now();
  const existing = [...clients.entries()].find(([, entry]) => connectionTokenKey(entry.token) === tokenConnectionKey);
  if (existing) throw connectionConflict(`This token is already connected as ${existing[0]}`);
  if (connectingTokens.has(tokenConnectionKey)) throw connectionConflict('This token is already being connected');
  if (requestedNameKey && connectingAccountNames.has(requestedNameKey)) {
    throw connectionConflict(`Connection already in progress for account ${finalName}`);
  }
  // A connected account whose token Discord refuses is waiting for this new one.
  const renewedName = [...clients].find(([, entry]) => entry.requestsRefusedUntil && tokenUserId(normalizedToken) === String(entry.client?.user?.id || ''))?.[0] || null;
  if (requestedNameKey) {
    const existingName = [...clients.keys()].find((accountName) => accountName.toLocaleLowerCase() === requestedNameKey);
    if (existingName && existingName !== renewedName) throw connectionConflict(`An account named ${existingName} is already connected`);
  }
  connectingTokens.add(tokenConnectionKey);
  if (requestedNameKey) connectingAccountNames.add(requestedNameKey);
  const knownSavedName = renewedName || offlineSavedAccountName(tokenUserId(normalizedToken), normalizedToken);
  const profileAccountName = knownSavedName || finalName || hashSecret(tokenConnectionKey).slice(0, 16);
  let activeProfileName = profileAccountName;
  let clientOptions = null;
  let client = null;
  // What Discord asks the owner to do on this account, such as verifying a phone
  // number. The page shows it, so that the account does not fail in silence.
  let requiredAction = null;
  let onRequiredAction = () => {};
  try {
    clientOptions = humanSuite.profiles.makeClientOptions(
      profileAccountName,
      {
        checkUpdate: false,
        fetchAllMembers: false,
        // Playing scans at most the newest 50 messages per channel. Bound this
        // reconstructible cache to that same window and expire old cache entries;
        // this never deletes Discord messages or persisted accounts/sessions.
        makeCache: Options.cacheWithLimits({ ...Options.defaultMakeCacheSettings, MessageManager: 50 }),
        sweepers: { ...Options.defaultSweeperSettings, messages: { interval: 300, lifetime: 1800 } },
        // Discord can limit joining for hours. The library would wait in silence and
        // join much later; this way the person is told how long the limit lasts.
        rejectOnRateLimit: ({ method, route }) => method === 'post' && route.startsWith('/invites/'),
      }
    );
    client = new Client(clientOptions);
    // Discord tells it at the login and when it changes; nothing means it is done.
    client.on('raw', (packet) => {
      // The login that the token belongs to ended or changed: a logout, or a new password.
      if (packet?.t === 'AUTH_SESSION_CHANGE') console.warn(`[accounts] ${finalName || knownSavedName || 'a new account'}: Discord changed the login session of this account (a logout or a new password)`);
      if (packet?.t !== 'READY' && packet?.t !== 'USER_REQUIRED_ACTION_UPDATE') return;
      const next = packet.d?.required_action ? String(packet.d.required_action).slice(0, 80) : null;
      if (next === requiredAction) return;
      requiredAction = next;
      console.warn(`[accounts] ${finalName || knownSavedName || 'a new account'}: ${next ? `Discord requires an action on this account (${next})` : 'Discord requires no action on this account any more'}`);
      onRequiredAction();
    });
    await humanSuite.loginQueue.enqueue(
      async () => {
        // Validate through REST first. Revoked tokens fail here without allocating
        // a Gateway/WebSocket session, which is much cheaper during bulk restore.
        const response = await requestTokenOwner(normalizedToken, clientOptions);
        if (!response.ok) throw await discordPreflightError(response);
        await client.login(normalizedToken);
        await humanSuite.behavior.pauseAfterReady(profileAccountName);
      },
      { accountName: profileAccountName }
    );
  } catch (error) {
    // login() can fail before the client reaches the ready state. Always
    // destroy that partially-created client so failed attempts do not retain
    // Gateway listeners, sockets, timers, or caches in memory.
    try { await client?.destroy?.(); } catch {}
    const wouldBeRemoved = discordErrorKind(error) === 'invalid-credential' && offlineSavedAccountName(null, normalizedToken);
    if (wouldBeRemoved && !await refusalIsConfirmed(normalizedToken, clientOptions)) throw Object.assign(new Error(UNCONFIRMED_REFUSAL), { status: 503 });
    throw error;
  } finally {
    connectingTokens.delete(tokenConnectionKey);
    if (requestedNameKey) connectingAccountNames.delete(requestedNameKey);
  }
  if (wasRemovedSince(normalizedToken, startedAt)) {
    try { await client.destroy?.(); } catch {}
    humanSuite.forgetAccount(profileAccountName);
    throw new Error(REMOVED_MEANWHILE);
  }
  // Another token of an already connected user would open a second Gateway
  // session for it, and the two would take the voice room from each other.
  const sameUser = client.user?.id && [...clients.entries()].find(([, item]) => String(item.client?.user?.id || '') === String(client.user.id));
  // Discord accepted the new token, so the connection with the refused one ends. The
  // account goes on below like one that was offline, with its room, tasks and settings.
  if (sameUser?.[1].requestsRefusedUntil) takeAccountOffline(sameUser[0], REQUESTS_PAUSED);
  else if (sameUser) {
    try { await client.destroy?.(); } catch {}
    throw connectionConflict(`هذا الحساب متصل مسبقًا باسم "${sameUser[0]}"؛ لا يمكن تشغيل نفس الحساب مرتين`);
  }
  // An account that was offline continues its saved entry, also with a new token.
  // Without this it would be listed a second time, next to its settings.
  const savedName = offlineSavedAccountName(client.user?.id, normalizedToken);
  if (savedName) {
    const keepsName = !finalName || /^account-\d+$/i.test(finalName);
    if (keepsName || !renamePersistedAccount(savedName, finalName)) finalName = savedName;
    else if (savedName !== activeProfileName && savedName !== finalName) {
      humanSuite.renameAccount(savedName, finalName);
    } else if (activeProfileName !== finalName) {
      humanSuite.renameAccount(activeProfileName, finalName);
      activeProfileName = finalName;
    }
    savedAccountRecords.set(finalName, { ...savedAccountRecords.get(finalName), token: normalizedToken });
  }
  const generatedAlias = /^account-\d+$/i.test(finalName);
  if (!finalName || generatedAlias) {
    const discordName = client.user?.globalName || client.user?.username || client.user?.tag || client.user?.id;
    const previousName = finalName;
    const discordDerivedName = String(discordName || `account-${clients.size + 1}`).trim().slice(0, 48);
    // A Discord name of the reserved shape would share the device of an unnamed account.
    const preferredName = isReservedAccountName(discordDerivedName) ? `${discordDerivedName}-acct` : discordDerivedName;
    if (generatedAlias && !renamePersistedAccount(previousName, preferredName)) {
      finalName = uniqueSavedAccountName(preferredName, normalizedToken);
      renamePersistedAccount(previousName, finalName);
    } else finalName = preferredName;
  }
  finalName = uniqueSavedAccountName(finalName, normalizedToken);
  if (finalName && finalName !== activeProfileName) {
    humanSuite.renameAccount(activeProfileName, finalName);
    activeProfileName = finalName;
  }
  const duplicateName = [...clients.keys()].find((accountName) => accountName.toLowerCase() === finalName.toLowerCase());
  if (duplicateName) {
    try { await client.destroy(); } catch {}
    throw connectionConflict(`An account named ${duplicateName} is already connected; disconnect it with the Discord self-command before reconnecting`);
  }
  const entry = { client, token: normalizedToken, savedAt: Date.now(), connectedAt: Date.now(), lastSeenAt: Date.now(), lastError: null, requiredAction };
  // Event handlers below read finalName, so a later rename must reach them.
  entry.renameTo = (nextName) => { finalName = nextName; };
  const isCurrentClient = () => clients.get(finalName) === entry;
  clearConnectedAccountCache(finalName);
  clients.set(finalName, entry);
  removeAccountRecordByName(failedAccountRecords, finalName);
  persistConnectedAccounts();
  // Discord refused something of this account: is it the token itself? Refused requests
  // alone remove nobody: Discord can answer them with 401 while the Gateway stays open and
  // the account keeps its room. Only when Discord also closes the Gateway for good is the
  // token dead. `client.ws.status` cannot tell: it stays "ready" after that close.
  let closedForGood = false;
  let checkingToken = false;
  const setRequestsRefused = (until) => {
    entry.requestsRefusedUntil = until;
    emitLive('account.health.changed', { account: accountHealth(finalName, entry) });
  };
  entry.requestAccepted = () => { if (entry.requestsRefusedUntil && !requestsArePaused(entry)) setRequestsRefused(0); };
  // `cause`: the request that was refused, for the log.
  entry.checkToken = async (cause = 'the connection') => {
    if (checkingToken || !isCurrentClient() || (requestsArePaused(entry) && !closedForGood)) return;
    checkingToken = true;
    const confirmed = await refusalIsConfirmed(normalizedToken, clientOptions);
    checkingToken = false;
    if (!isCurrentClient()) return;
    if (!closedForGood) {
      if (!confirmed) return;
      setRequestsRefused(Date.now() + REFUSED_REQUESTS_PAUSE_MS);
      console.warn(`[accounts] ${finalName}: Discord refuses its token (401), first for ${cause}, ${Math.round((Date.now() - entry.connectedAt) / 1000)}s after it connected; its connection is open, so the account is kept and its requests pause`);
    } else if (confirmed) removeAccountsOfRefusedToken(normalizedToken);
    else takeAccountOffline(finalName, UNCONFIRMED_REFUSAL);
  };
  const sendRequest = client.rest.request;
  client.rest.request = async (...args) => {
    const usesToken = args[2]?.auth !== false;
    if (usesToken && requestsArePaused(entry)) throw requestsPausedError();
    try {
      const answer = await sendRequest.apply(client.rest, args);
      if (usesToken) entry.requestAccepted();
      return answer;
    }
    catch (error) { if (error?.httpStatus === 401) entry.checkToken(`${args[0]} ${args[2]?.route || ''}`.trim()); throw error; }
  };
  const markError = (error) => {
    if (!isCurrentClient()) return;
    if (isInvalidCredentialError(error)) entry.checkToken();
    entry.lastError = redact(error?.message || String(error || 'Unknown Discord client error'));
    entry.lastSeenAt = Date.now();
    emitLive('account.health.changed', { account: accountHealth(finalName, entry) });
  };
  client.on?.('error', markError);
  client.on?.('ready', () => { if (!isCurrentClient()) return; entry.lastError = null; entry.lastSeenAt = Date.now(); emitLive('account.health.changed', { account: accountHealth(finalName, entry) }); });
  client.on?.('disconnect', () => { if (!isCurrentClient()) return; entry.lastSeenAt = Date.now(); emitLive('account.health.changed', { account: accountHealth(finalName, entry) }); });
  client.on?.('voiceStateUpdate', (oldState, newState) => {
    if (!isCurrentClient()) return;
    handleGatewayVoiceState(finalName, entry, oldState, newState);
    refreshCachedVoiceRoomCounts(finalName, client, oldState, newState);
  });
  const reportGatewayHealth = () => { if (!isCurrentClient()) return; entry.lastSeenAt = Date.now(); emitLive('account.health.changed', { account: accountHealth(finalName, entry) }); };
  onRequiredAction = () => { entry.requiredAction = requiredAction; reportGatewayHealth(); };
  const onGatewayReady = async (newSession) => {
    if (!isCurrentClient()) return;
    entry.lastError = null;
    reportGatewayHealth();
    try { await flushPendingVoiceLeavesForAccount(finalName); }
    catch (error) { logMediaEvent('warn', 'voice.leave_retry_failed', { account: finalName, error: error?.message || String(error) }); }
    // A resumed session keeps its room; a new one starts outside every room and is put back once.
    if (!newSession || !isCurrentClient()) return;
    checkPlayingAfterConnect(finalName);
    syncInitialGatewayVoiceState(finalName, entry);
    await restoreSavedVoiceRoom(entry, 'gateway-start');
  };
  const runGatewayReady = (newSession) => onGatewayReady(newSession).catch((error) => logMediaEvent('warn', 'voice.restore.failed', { account: finalName, error: error?.message || String(error) }));
  client.on?.('shardReady', () => runGatewayReady(true));
  client.on?.('shardResume', () => runGatewayReady(false));
  const onShardDisconnect = (event) => {
    if (!isCurrentClient()) return;
    entry.lastError = `Gateway disconnected with code ${Number(event?.code ?? event?.closeCode ?? 0) || 'unknown'}`;
    reportGatewayHealth();
    // The library does not connect again after this close.
    if (isInvalidCredentialClose(event)) { closedForGood = true; entry.checkToken(); }
  };
  client.on?.('shardDisconnect', onShardDisconnect);
  for (const event of ['shardReconnecting', 'shardError']) client.on?.(event, reportGatewayHealth);
  watchGuildCatalogEvents(() => finalName, entry);
  if (!client.__voiceStudioHandlersInstalled) {
    client.__voiceStudioHandlersInstalled = true;
    client.on?.('messageCreate', (message) => { if (isCurrentClient()) wakePlaying(finalName, message); });
    client.on?.('messageUpdate', (_before, message) => { if (isCurrentClient()) wakePlaying(finalName, message); });
    client.on?.('messageCreate', (message) => {
      Promise.resolve(handlePlayingDiscordCommand(client, message)).catch((error) => {
        const command = playingCommandText(message);
        if (/^(?:on|off|start|stop|disconnect|time(?:\s|$)|rot(?:\s|$))/.test(command)) {
          logPlayingCommand('handler_exception', {
            command, messageId: String(message?.id || '') || null,
            authorId: String(message?.author?.id || '') || null,
            listenerId: String(client?.user?.id || '') || null,
            error: redact(error?.message || error).slice(0, 500),
          }, 'error');
        }
        console.warn('[playing-command] failed:', redact(error?.message || error));
      });
    });
  }
  emitLive('account.connected', { account: accountHealth(finalName, entry), client: buildClientSnapshots().find((item) => item.name === finalName) || null });
  scheduleCatalogEvent(null, finalName);

  // The first Gateway start of this login goes through the same steps as every later
  // new session (Playing check, voice state sync, room restore), once, after a short settle.
  setTimeout(() => runGatewayReady(true), 1200).unref?.();

  return {
    name: finalName,
    username: client.user?.tag || client.user?.username || finalName,
    displayName: client.user?.globalName || client.user?.username || finalName,
    nickname: client.user?.globalName || client.user?.username || finalName,
    id: client.user?.id || null,
    avatar: client.user?.displayAvatarURL?.({ size: 128 }) || null,
  };
}

function authCookieFlags(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return `Path=/; HttpOnly; SameSite=Strict${req.secure || forwardedProto === 'https' ? '; Secure' : ''}`;
}
/** Counts a try at a password. More than ten in a quarter of an hour are refused; the caller takes a right one off again. */
function passwordAttempt(attempts, req) {
  const now = Date.now();
  const attempt = getRateLimitBucket(attempts, req.ip || req.socket.remoteAddress || 'unknown', now);
  if (now - attempt.start > 15 * 60 * 1000) { attempt.start = now; attempt.count = 0; }
  attempt.count += 1;
  return { attempt, refused: attempt.count > 10 };
}
app.post('/api/auth', (req, res) => {
  if (!AUTH_ENABLED) return ok(res, { authenticated: true, required: false, role: 'owner' });
  // Otherwise every password would be called wrong, and nobody could find out why.
  if (!process.env.APP_PASSWORD && !process.env.CLIENT_PASSWORD) return fail(res, new Error('No access password is set on this server'), 503);
  const supplied = String(req.body?.password || '');
  const { attempt, refused } = passwordAttempt(authAttempts, req);
  if (refused) return fail(res, new Error('Too many authentication attempts; try again later'), 429);
  if (!supplied || supplied.length > 256) return fail(res, new Error('Invalid access password'), 401);
  const ownerPassword = Buffer.from(process.env.APP_PASSWORD || ''); const suppliedPassword = Buffer.from(supplied);
  const ownerMatches = ownerPassword.length === suppliedPassword.length && crypto.timingSafeEqual(ownerPassword, suppliedPassword);
  let role = ownerMatches ? 'owner' : null;
  if (!role && process.env.CLIENT_PASSWORD) {
    const clientPassword = Buffer.from(process.env.CLIENT_PASSWORD); const clientMatches = clientPassword.length === suppliedPassword.length && crypto.timingSafeEqual(clientPassword, suppliedPassword);
    if (clientMatches) role = 'client';
  }
  if (!role) return fail(res, new Error('Invalid access password'), 401);
  let deviceCookie = null;
  if (role === 'client') {
    const current = readClientBinding(); const suppliedDevice = parseCookies(req)[CLIENT_DEVICE_COOKIE];
    const passwordFingerprint = hashSecret(process.env.CLIENT_PASSWORD);
    if (isActiveClientBinding(current)) {
      if (!suppliedDevice || !hashesEqual(current.deviceHash, hashSecret(suppliedDevice))) return fail(res, new Error('This client password is already bound to another device'), 403);
      deviceCookie = suppliedDevice;
    } else {
      deviceCookie = crypto.randomBytes(32).toString('base64url');
      try { writeClientBinding({ passwordFingerprint, deviceHash: hashSecret(deviceCookie), boundAt: Date.now() }); } catch (error) { return fail(res, error, 500); }
    }
  }
  // Only wrong passwords use up the attempts. The earlier ones still count, or the
  // client could log in now and then and go on guessing the owner's password.
  attempt.count -= 1;
  const value = makeAuthCookie(role, role === 'owner' ? process.env.APP_PASSWORD : process.env.CLIENT_PASSWORD);
  const flags = authCookieFlags(req);
  const cookies = [`${AUTH_COOKIE}=${encodeURIComponent(value)}; Max-Age=${Math.floor(AUTH_TTL_MS / 1000)}; ${flags}`];
  if (deviceCookie) cookies.push(`${CLIENT_DEVICE_COOKIE}=${encodeURIComponent(deviceCookie)}; Max-Age=${Math.floor(CLIENT_DEVICE_TTL_MS / 1000)}; ${flags}`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', cookies);
  return ok(res, { authenticated: true, required: true, role });
});
app.get('/api/auth/status', (req, res) => ok(res, { authenticated: hasValidAuth(req), required: AUTH_ENABLED, role: req.authRole || null, clientBound: isActiveClientBinding(readClientBinding()) }));

const requestBuckets = new Map();
const authAttempts = new Map();
const backupAttempts = new Map();
const MAX_RATE_LIMIT_BUCKETS = 10000;
function getRateLimitBucket(map, key, now, maxSize = MAX_RATE_LIMIT_BUCKETS) {
  const existing = map.get(key);
  if (existing) return existing;
  if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  const bucket = { start: now, count: 0 };
  map.set(key, bucket);
  return bucket;
}
function pruneRateLimitBuckets(map, now, ttlMs, maxSize = MAX_RATE_LIMIT_BUCKETS) {
  for (const [key, bucket] of map) {
    if (!Number.isFinite(bucket?.start) || now - bucket.start > ttlMs) map.delete(key);
  }
  while (map.size > maxSize) map.delete(map.keys().next().value);
  return map.size;
}
const rateLimitSweepTimer = setInterval(() => {
  const now = Date.now();
  pruneRateLimitBuckets(requestBuckets, now, 120000);
  pruneRateLimitBuckets(authAttempts, now, 30 * 60 * 1000);
  pruneRateLimitBuckets(backupAttempts, now, 30 * 60 * 1000);
}, 60 * 1000);
rateLimitSweepTimer.unref?.();
function originGuard(req, res, next) {
  if (req.method === 'GET' || req.path === '/auth') return next();
  if (req.get('x-voice-studio') !== '1') return res.status(403).json({ success: false, error: 'Invalid request context' });
  const origin = req.get('origin');
  if (!origin) return next();
  try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ success: false, error: 'Cross-origin request blocked' }); } catch { return res.status(403).json({ success: false, error: 'Invalid request origin' }); }
  return next();
}
function positiveLimit(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function rateLimit(req, res, next) {
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  const key = `${req.ip}:${isRead ? 'read' : 'write'}`;
  const limit = isRead
    ? positiveLimit(process.env.API_READ_LIMIT_PER_MINUTE, 600)
    : positiveLimit(process.env.API_WRITE_LIMIT_PER_MINUTE, 120);
  const now = Date.now(); const bucket = getRateLimitBucket(requestBuckets, key, now);
  if (now - bucket.start >= 60000) { bucket.start = now; bucket.count = 0; }
  bucket.count += 1;
  const remaining = Math.max(0, limit - bucket.count);
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  if (bucket.count > limit) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.start + 60000 - now) / 1000))));
    return res.status(429).json({ success: false, error: 'Too many requests; try again shortly' });
  }
  res.setHeader('Cache-Control', 'no-store');
  return next();
}
app.use('/api', rateLimit, originGuard, requireAuth);
// Ends the login of this browser. The device cookie stays, because the client
// password works only on the device that has it.
app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${AUTH_COOKIE}=; Max-Age=0; ${authCookieFlags(req)}`);
  return ok(res);
});
app.get('/version', (_req, res) => res.json({ success: true, version: getBuildVersion() }));
function runtimeResourceMetrics() {
  let guilds = 0;
  let channels = 0;
  let members = 0;
  let voiceStates = 0;
  for (const entry of clients.values()) {
    const guildCache = entry.client?.guilds?.cache;
    if (!guildCache) continue;
    guilds += guildCache.size || 0;
    for (const guild of guildCache.values()) {
      channels += guild.channels?.cache?.size || 0;
      members += guild.members?.cache?.size || 0;
      voiceStates += guild.voiceStates?.cache?.size || 0;
    }
  }
  const memory = process.memoryUsage();
  const toMs = (value) => Number.isFinite(value) ? Math.round(value / 1e6 * 100) / 100 : 0;
  const eventLoopDelayMs = { mean: toMs(eventLoopHistogram.mean), p95: toMs(eventLoopHistogram.percentile(95)), max: toMs(eventLoopHistogram.max) };
  eventLoopHistogram.reset();
  return {
    sampledAt: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    memoryBytes: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external, arrayBuffers: memory.arrayBuffers || 0 },
    eventLoopDelayMs,
    active: { accounts: clients.size, voiceSessions: voiceSessions.size },
    discordCache: { guilds, channels, members, voiceStates },
    appCache: { voiceGuildCatalogAccounts: voiceGuildCatalogCache.size, pendingVoiceStateChecks: pendingVoiceStateChecks.size },
  };
}
app.get('/api/health', (_req, res) => ok(res, { service: 'voice-studio', connected: clients.size, savedAccounts: savedAccountRecords.size, dataDir: DATA_DIR, accountFile: path.basename(resolveDataFile('accounts.enc')), accountStorage: { status: !accountStoreChecked ? 'checking' : accountStoreUnreadable ? 'unreadable' : 'ready', writesBlocked: accountStoreUnreadable }, watchdog: { enabled: true, intervalMs: WATCHDOG_INTERVAL_MS, running: watchdogRunning, observations: watchdogObservations.size }, resources: runtimeResourceMetrics(), accounts: [...clients.entries()].map(([name, entry]) => accountHealth(name, entry)) }));
let resourceCpuPrevious = process.cpuUsage();
let resourceCpuAt = process.hrtime.bigint();
function directoryBytes(root) {
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      } catch {}
    }
  }
  return total;
}
function cgroupMemoryLimit() {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw !== 'max') {
        const value = Number(raw);
        if (Number.isFinite(value) && value > 0 && value < 2 ** 60) return value;
      }
    } catch {}
  }
  return os.totalmem();
}
app.get('/api/resources', (_req, res) => {
  const now = process.hrtime.bigint();
  const elapsedMicros = Number(now - resourceCpuAt) / 1000;
  const cpuNow = process.cpuUsage();
  const cpuMicros = (cpuNow.user - resourceCpuPrevious.user) + (cpuNow.system - resourceCpuPrevious.system);
  resourceCpuPrevious = cpuNow;
  resourceCpuAt = now;
  const cpuPercent = elapsedMicros > 0 ? Math.max(0, Math.min(100, cpuMicros / elapsedMicros * 100)) : 0;
  const memory = process.memoryUsage();
  const memoryLimit = cgroupMemoryLimit();
  let filesystem = null;
  try {
    const stat = fs.statfsSync(DATA_DIR);
    filesystem = { totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize, usedBytes: (stat.blocks - stat.bfree) * stat.bsize };
  } catch {}
  return ok(res, {
    sampledAt: Date.now(),
    cpu: { processPercent: cpuPercent, cores: os.cpus().length },
    memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, externalBytes: memory.external, limitBytes: memoryLimit },
    storage: { dataDirectoryBytes: directoryBytes(DATA_DIR), filesystem },
    source: 'application-container',
    billing: { available: false, note: 'Railway account usage and billing are not exposed by container measurements.' },
  });
});
app.get('/api/storage/status', (_req, res) => {
  const accountFile = resolveDataFile('accounts.enc');
  const files = ['accounts.enc', 'voice-sessions.json', 'automation-tasks.json', 'playing-sessions.json'].map((name) => {
    const file = resolveDataFile(name);
    let bytes = 0;
    try { bytes = fs.statSync(file).size; } catch {}
    return { name, path: file, exists: fs.existsSync(file), bytes };
  });
  return ok(res, { dataDir: DATA_DIR, accountFile, savedAccounts: savedAccountRecords.size, connectedAccounts: clients.size, files });
});
// The backup holds every account, and an account that is removed does not come back. So
// both ask each time for a password of their own. It is only in the settings of the
// server, because others can read the code. The right one opens what it was asked for
// during some minutes, in this browser only.
const BACKUP_COOKIE = 'voice_studio_backup';
const REMOVAL_COOKIE = 'voice_studio_removal';
const PASSWORD_OPEN_MS = 10 * 60 * 1000;
const openedByPassword = new Map(); // the cookie's name and the hash of its value -> until when
const openingKey = (cookie, value) => `${cookie}:${hashSecret(value)}`;
/** Says whether the password was right. If not, the answer is sent already. */
function openByPassword(req, res, cookie) {
  const refuse = (message, status) => { fail(res, new Error(message), status); return false; };
  if (req.authRole !== 'owner') return refuse('Owner access required', 403);
  if (!process.env.BACKUP_PASSWORD) return refuse('BACKUP_PASSWORD is not set on this server', 503);
  const { attempt, refused } = passwordAttempt(backupAttempts, req);
  if (refused) return refuse('Too many authentication attempts; try again later', 429);
  if (!hashesEqual(hashSecret(req.body?.password || ''), hashSecret(process.env.BACKUP_PASSWORD))) return refuse('Wrong backup password', 403);
  attempt.count -= 1;
  const now = Date.now();
  for (const [key, endsAt] of openedByPassword) if (endsAt <= now) openedByPassword.delete(key);
  const opened = crypto.randomBytes(32).toString('base64url');
  openedByPassword.set(openingKey(cookie, opened), now + PASSWORD_OPEN_MS);
  res.setHeader('Set-Cookie', `${cookie}=${opened}; Max-Age=${PASSWORD_OPEN_MS / 1000}; ${authCookieFlags(req)}`);
  return true;
}
const isOpenByPassword = (req, cookie) => (openedByPassword.get(openingKey(cookie, parseCookies(req)[cookie] || '')) || 0) > Date.now();
app.post('/api/storage/portable-backup/open', (req, res) => {
  if (openByPassword(req, res, BACKUP_COOKIE)) ok(res, { ...portableBackupSummary(), openForMs: PASSWORD_OPEN_MS });
});
app.get('/api/storage/portable-backup', (req, res) => {
  if (req.authRole !== 'owner') return fail(res, new Error('Owner access required'), 403);
  if (!isOpenByPassword(req, BACKUP_COOKIE)) return fail(res, new Error('Enter the backup password first'), 403);
  try {
    const backup = portableBackupPayload();
    const text = JSON.stringify(backup);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="voice-studio-backup-${backup.createdAt.replace(/[:.]/g, '-')}.json"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.end(text);
  } catch (error) { return fail(res, error, 400); }
});
function dashboardSnapshot() { return { clients: buildClientSnapshots(), sessions: buildVoiceSessionSnapshots(), refusedAccounts }; }
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  let blocked = false;
  let pendingResync = false;
  let closed = false;
  const send = (event) => {
    if (closed || res.destroyed || res.writableEnded) return;
    if (blocked) { pendingResync = true; return; }
    if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) blocked = true;
  };
  const onDrain = () => {
    blocked = false;
    if (pendingResync) { pendingResync = false; send({ type: 'resync.required', at: Date.now(), seq: liveEventSequence }); }
  };
  // An event and not a comment, so that the page notices when nothing arrives any more.
  const heartbeat = setInterval(() => { if (!blocked) send({ type: 'heartbeat', at: Date.now() }); }, 25000);
  heartbeat.unref?.();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    liveEvents.off('event', send);
    res.off('drain', onDrain);
  };
  res.on('drain', onDrain);
  liveEvents.on('event', send);
  send({ type: 'snapshot', at: Date.now(), seq: liveEventSequence, ...dashboardSnapshot() });
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
});
app.get('/api/accounts/health', (_req, res) => ok(res, { accounts: [...clients.entries()].map(([name, entry]) => accountHealth(name, entry)) }));
app.get('/api/discord/clients', (_req, res) => ok(res, { clients: buildClientSnapshots() }));
app.get('/api/discord/commands', (_req, res) => ok(res, { settings: commandSettings(), timedRoom: timedRoomSnapshot(), recent: recentCommands }));
app.get('/api/dashboard/snapshot', (_req, res) => ok(res, dashboardSnapshot()));
function accountLimitMessage() {
  return `وصلت إلى الحد الحالي (${limit} حسابًا). يُرجى دفع 20$ لزيادة الحد إلى ${limit + 10} حسابًا.`;
}
function reserveAccountConnectSlots(requestedCount) {
  const available = Math.max(0, limit - clients.size - pendingAccountConnectReservations);
  const accepted = Math.min(Math.max(0, Math.floor(Number(requestedCount) || 0)), available);
  pendingAccountConnectReservations += accepted;
  return { accepted, reserved: accepted, blocked: Math.max(0, requestedCount - accepted), message: accountLimitMessage() };
}
function releaseAccountConnectSlots(count) {
  pendingAccountConnectReservations = Math.max(0, pendingAccountConnectReservations - Math.max(0, Number(count) || 0));
}
const pendingServerJoins = new Set();
// How joining went for each account. It is kept here because the person leaves the
// page to finish a step in the Discord app, and phones pause a page in the background.
const joinProcesses = new Map(); // lower-case account name -> its latest process
let joinRun = null; // the accounts that join one after another: { id, active, stopping, guild, total, done, current, nextAt, cooldownMs }
let joinRunStop = null; // aborts the waits of the account that is joining now
const inviteResolutionCache = new Map();
const INVITE_CACHE_TTL_MS = Math.max(5000, Number(process.env.TS_INVITE_CACHE_TTL_MS || 45_000));
const TS_JOIN_CONCURRENCY = Math.max(1, Math.min(10, Number(process.env.TS_JOIN_CONCURRENCY || 3)));
const TS_JOIN_MAX_ATTEMPTS = Math.max(1, Math.min(6, Number(process.env.TS_JOIN_MAX_ATTEMPTS || 4)));
const MAX_JOIN_WAIT_MS = 20_000; // a longer limit is reported instead of waited for
const TS_CHECK_CONCURRENCY = Math.max(1, Math.min(12, Number(process.env.TS_CHECK_CONCURRENCY || 6)));
const CAPTCHA_PROVIDER = String(process.env.CAPTCHA_PROVIDER || '').trim().toLowerCase();
const CAPTCHA_API_KEY = String(process.env.CAPTCHA_API_KEY || '').trim();
const CAPTCHA_WEBHOOK_URL = String(process.env.CAPTCHA_WEBHOOK_URL || '').trim();
const CAPTCHA_TIMEOUT_MS = Math.max(15_000, Number(process.env.CAPTCHA_TIMEOUT_MS || 120_000));
const CAPTCHA_SERVICE_CONFIGURED = Boolean((['capsolver', '2captcha'].includes(CAPTCHA_PROVIDER) && CAPTCHA_API_KEY) || CAPTCHA_WEBHOOK_URL);

function extractCaptchaPayload(error) {
  const raw = error?.rawError || error?.data || error?.response?.data || error;
  if (!raw || typeof raw !== 'object') return null;
  const sitekey = raw.captcha_sitekey || raw.sitekey || null;
  const rqdata = raw.captcha_rqdata || raw.rqdata || null;
  const rqtoken = raw.captcha_rqtoken || raw.rqtoken || null;
  const sessionId = raw.captcha_session_id || raw.session_id || null;
  const service = String(raw.captcha_service || 'hcaptcha').toLowerCase();
  const isCaptcha = Boolean(sitekey)
    || (Array.isArray(raw.captcha_key) && raw.captcha_key.length > 0)
    || isCaptchaChallengeError(error);
  if (!isCaptcha) return null;
  return { sitekey, rqdata, rqtoken, sessionId, service, raw };
}

async function solveDiscordCaptcha(challenge, accountName, client) {
  if (!challenge?.sitekey) {
    throw new Error('CAPTCHA challenge detected but missing captcha_sitekey');
  }
  const pageUrl = 'https://discord.com/channels/@me';
  const userAgent = client?.options?.http?.headers?.['User-Agent']
    || PROFILE_CATALOG.find((entry) => entry.selectable !== false && entry.browserUserAgent)?.browserUserAgent;
  const deadline = Date.now() + CAPTCHA_TIMEOUT_MS;

  if (CAPTCHA_PROVIDER === 'capsolver' && CAPTCHA_API_KEY) {
    const createRes = await fetch('https://api.capsolver.com/createTask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientKey: CAPTCHA_API_KEY,
        task: {
          type: 'HCaptchaTaskProxyLess',
          websiteURL: pageUrl,
          websiteKey: challenge.sitekey,
          userAgent,
          ...(challenge.rqdata ? { enterprisePayload: { rqdata: challenge.rqdata } } : {}),
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const created = await createRes.json();
    if (created.errorId) throw new Error(`CapSolver error: ${created.errorDescription || created.errorCode}`);
    if (created.solution?.gRecaptchaResponse) return created.solution.gRecaptchaResponse;
    const taskId = created.taskId;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      const pollRes = await fetch('https://api.capsolver.com/getTaskResult', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: CAPTCHA_API_KEY, taskId }),
        signal: AbortSignal.timeout(15_000),
      });
      const polled = await pollRes.json();
      if (polled.errorId) throw new Error(`CapSolver poll error: ${polled.errorDescription || polled.errorCode}`);
      if (polled.status === 'ready' && polled.solution?.gRecaptchaResponse) {
        return polled.solution.gRecaptchaResponse;
      }
    }
    throw new Error('CapSolver CAPTCHA timeout');
  }

  if (CAPTCHA_PROVIDER === '2captcha' && CAPTCHA_API_KEY) {
    const createRes = await fetch('https://api.2captcha.com/createTask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientKey: CAPTCHA_API_KEY,
        task: {
          type: 'HCaptchaTaskProxyless',
          websiteURL: pageUrl,
          websiteKey: challenge.sitekey,
          userAgent,
          ...(challenge.rqdata ? { enterprisePayload: { rqdata: challenge.rqdata } } : {}),
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const created = await createRes.json();
    if (created.errorId) throw new Error(`2Captcha error: ${created.errorDescription || created.errorCode}`);
    const taskId = created.taskId;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      const pollRes = await fetch('https://api.2captcha.com/getTaskResult', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: CAPTCHA_API_KEY, taskId }),
        signal: AbortSignal.timeout(15_000),
      });
      const polled = await pollRes.json();
      if (polled.errorId) throw new Error(`2Captcha poll error: ${polled.errorDescription || polled.errorCode}`);
      if (polled.status === 'ready' && polled.solution?.gRecaptchaResponse) {
        return polled.solution.gRecaptchaResponse;
      }
    }
    throw new Error('2Captcha CAPTCHA timeout');
  }

  if (CAPTCHA_WEBHOOK_URL) {
    const res = await fetch(CAPTCHA_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account: accountName,
        service: challenge.service,
        sitekey: challenge.sitekey,
        rqdata: challenge.rqdata,
        rqtoken: challenge.rqtoken,
        sessionId: challenge.sessionId,
        pageUrl,
        userAgent,
      }),
      signal: AbortSignal.timeout(CAPTCHA_TIMEOUT_MS),
    });
    const data = await res.json();
    const token = data?.captchaKey || data?.token || data?.solution || null;
    if (!token) throw new Error('CAPTCHA webhook did not return a solution token');
    return token;
  }

  throw new Error('CAPTCHA_SOLVER_NOT_CONFIGURED: Set CAPTCHA_PROVIDER (capsolver|2captcha) + CAPTCHA_API_KEY or CAPTCHA_WEBHOOK_URL');
}

async function resolveInviteCached(client, inviteCode) {
  const cached = inviteResolutionCache.get(inviteCode);
  if (cached && cached.expiresAt > Date.now()) return cached.invite;
  const invite = await client.fetchInvite(inviteCode);
  if (invite?.guild?.id) {
    inviteResolutionCache.set(inviteCode, { invite, expiresAt: Date.now() + INVITE_CACHE_TTL_MS });
  }
  return invite;
}
/** A dead token says nothing about the invite; then the next account asks. */
async function resolveInviteWithAny(connected, inviteCode) {
  for (const client of connected) {
    try { return await resolveInviteCached(client, inviteCode); }
    catch (error) { if (httpStatusOf(error) !== 401 || client === connected.at(-1)) throw error; }
  }
}

const joinOf = (account) => joinProcesses.get(String(account).toLocaleLowerCase());
const wantedSteps = (postJoin) => Object.fromEntries(['acceptRules', 'applyTag'].map((step) => [step, postJoin?.[step] === true]));
function recordJoinProcess(account, change, { fresh = false } = {}) {
  if (!fresh && !joinOf(account)) return; // The account was removed meanwhile.
  const join = { ...(fresh ? {} : joinOf(account)), ...change, account: String(account), updatedAt: Date.now() };
  joinProcesses.set(join.account.toLocaleLowerCase(), join);
  emitLive('join.process', join);
}
function renameJoinProcess(oldName, newName) {
  const join = joinOf(oldName);
  if (!join) return;
  joinProcesses.delete(String(oldName).toLocaleLowerCase());
  if (newName) joinProcesses.set(String(newName).toLocaleLowerCase(), { ...join, account: newName });
}

// The library's own acceptInvite() throws after every successful join: it asks for an
// invite flag by a name its current version (3.7.2) no longer has. This is the request
// it sends, and Discord's answer also says whether the server has rules to accept.
/** Posts the invite. A 429 keeps the time Discord named, whichever request sent it. `extra` adds to the request (e.g. headers). */
async function postDiscordInvite(client, inviteCode, extra = {}) {
  let retryAfterMs = 0;
  const onResponse = (request, response) => {
    if (response.status === 429 && request.method === 'post' && request.path === `/invites/${inviteCode}`) retryAfterMs = retryAfterValueMs(response.headers.get('retry-after'));
  };
  client.on('apiResponse', onResponse);
  try {
    return await client.api.invites(inviteCode).post({ DiscordContext: { location: 'Markdown Link' }, data: { session_id: client.sessionId }, ...extra });
  } catch (error) {
    if (retryAfterMs) error.retryAfterMs = retryAfterMs;
    throw error;
  } finally { client.off('apiResponse', onResponse); }
}
function acceptDiscordInvite(client, inviteCode) {
  return postDiscordInvite(client, inviteCode);
}

/** The HTTP status of a failed request. Without a JSON answer the library has it in `code`. */
const httpStatusOf = (error) => [error?.httpStatus, error?.status, error?.statusCode, error?.code].map(Number).find((status) => Number.isInteger(status) && status >= 400 && status <= 599) || null;

// Why Discord refuses an account that accepts an invite, and what helps. The codes are
// from Discord's list of JSON error codes. `needs: 'byHand'`: only the Discord app helps.
function joinFailure(error) {
  if (error?.explained) return { needs: null, text: error.message };
  const code = Number(error?.code);
  const status = httpStatusOf(error);
  if (isCaptchaChallengeError(error) || error?.captcha) return { needs: 'byHand', text: 'يطلب Discord التحقق من صاحب الحساب (CAPTCHA). افتح الدعوة بهذا الحساب في تطبيق Discord وأكمل الدخول؛ تتحدث الحالة هنا تلقائيًا.' };
  // On an invite "Unknown Message" with 403 is Discord's protection against abuse.
  if (code === 10008 && status === 403) return { needs: 'byHand', text: 'رفض Discord دخول هذا الحساب لأنه يراه نشاطًا غير معتاد. لا تكرر المحاولة من هنا؛ افتح الدعوة بهذا الحساب في تطبيق Discord.' };
  if (code === 340015) return { needs: null, text: 'قيّد Discord دخول هذا الحساب إلى سيرفرات جديدة. راجع حالة الحساب في إعدادات تطبيق Discord.' };
  if (code === 40002 || code === 50178) return { needs: null, text: 'يطلب Discord توثيق هذا الحساب أولًا بالبريد أو الجوال من تطبيق Discord.' };
  if (code === 30001) return { needs: null, text: 'وصل الحساب إلى الحد الأقصى من السيرفرات. أخرجه من سيرفر ثم أعد المحاولة.' };
  if (code === 40007) return { needs: null, text: 'الحساب محظور من هذا السيرفر.' };
  if (code === 50009) return { needs: null, text: 'مستوى التحقق في هذا السيرفر أعلى من مستوى الحساب. وثّق الحساب من تطبيق Discord.' };
  if (code === 10006 || code === 50270) return { needs: null, text: discordErrorDetails({ code: 10006 }) };
  if (isRateLimitFailure(error)) return { needs: null, retryAt: Date.now() + (discordRetryAfterMs(error) || 60_000), text: 'أوقف Discord دخول هذا الحساب إلى السيرفرات مؤقتًا. أعد المحاولة بعد انتهاء المدة.' };
  if (status >= 500) return { needs: null, text: 'خوادم Discord لا ترد الآن. أعد المحاولة بعد قليل.' };
  return { needs: null, text: discordErrorDetails(error, 'Discord invite join failed') };
}

/** Waits for `ms`, unless the run is stopped meanwhile. Resolves true if the time passed. */
function pauseUnlessStopped(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (passed) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(passed); };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
// Where several accounts take turns, each waits this long after the one before it: without
// it Discord sees many accounts do the same within seconds. The page can send another time.
const ACCOUNT_COOLDOWN_MS = 10_000;
const ACCOUNT_COOLDOWN_MAX_MS = 600_000;
function cooldownMsOf(seconds) {
  const given = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : ACCOUNT_COOLDOWN_MS;
  return Math.round(Math.min(ACCOUNT_COOLDOWN_MAX_MS, Math.max(0, given)));
}
/** The pause before the next account of a `run`. The page shows when it ends, and a stop ends it at once. */
async function coolDown(run, changed, signal) {
  if (!run.cooldownMs || run.stopping) return;
  run.nextAt = Date.now() + run.cooldownMs;
  changed();
  await pauseUnlessStopped(run.cooldownMs, signal);
  run.nextAt = null;
}
async function waitUntil(check, timeoutMs) {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const value = check();
    if (value || Date.now() >= deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
/** The server as this account sees it, or null if it did not arrive in time. */
async function waitForServer(client, guildId, timeoutMs = 8000) {
  const guild = await waitUntil(() => client.guilds?.cache?.get?.(guildId), timeoutMs);
  if (guild) return guild;
  // Discord normally announces the server by itself; its list is only asked once.
  try { return (await client.guilds.fetch())?.get?.(guildId) || null; } catch { return null; }
}

// Being a member is not always enough: until the rules are accepted, or the staff has
// approved the request, Discord allows the account nothing in the server.
function membershipNeeds(guild, features = guild?.features) {
  if (guild?.members?.me?.pending !== true) return null;
  return features?.includes('MEMBER_VERIFICATION_MANUAL_APPROVAL') ? 'approval' : 'rules';
}
const INVITES_DISABLED_TEXT = 'أوقفت إدارة السيرفر الدخول بالدعوات مؤقتًا. جرّب لاحقًا.';
const MEMBERSHIP_NEEDS_TEXT = {
  rules: 'دخل الحساب، وبقي قبول قوانين السيرفر. افتح السيرفر بهذا الحساب في تطبيق Discord ووافق عليها؛ لا يستطيع دخول الرومات قبل ذلك.',
  approval: 'دخل الحساب، وبقي طلب الانضمام. أكمله بهذا الحساب في تطبيق Discord وانتظر موافقة الإدارة؛ لا يستطيع دخول الرومات قبل ذلك.',
  staff: 'أُرسل طلب الانضمام، وينتظر موافقة إدارة السيرفر. تتحدث الحالة هنا تلقائيًا بعد قبوله.',
};

// --- What a server asks of a new member ------------------------------------------
// Questions, and its rules. If the person leaves that to the app, it accepts the rules
// and takes the first answer to every question that needs one. What it answered is kept
// in the record, so that the person sees it. Written answers are always left to them.
const newConditions = () => ({ rulesAccepted: false, answers: [], problems: [] });

async function answerServerQuestions(client, guildId) {
  const { enabled, prompts = [], responses = [] } = await client.api.guilds(guildId).onboarding.get();
  const questions = enabled ? prompts.filter((prompt) => prompt.in_onboarding) : [];
  if (!questions.length) return [];
  const chosen = new Set(responses); // Someone who was a member before keeps these.
  const answers = [];
  for (const { title, required, options } of questions) {
    if (!required || !options.length || options.some(({ id }) => chosen.has(id))) continue;
    chosen.add(options[0].id);
    answers.push({ question: title, answer: options[0].title });
  }
  const now = Date.now();
  const seen = (items) => Object.fromEntries(items.map(({ id }) => [id, now]));
  await client.api.guilds(guildId)['onboarding-responses'].post({ data: {
    onboarding_responses: [...chosen], onboarding_prompts_seen: seen(questions), onboarding_responses_seen: seen(questions.flatMap(({ options }) => options)),
  } });
  return answers;
}

// Sends the form with the rules. Discord answers APPROVED, or SUBMITTED if the staff decides.
async function acceptServerRules(client, guildId, inviteCode) {
  const form = await client.api.guilds(guildId)['member-verification'].get({ query: { with_guild: false, invite_code: inviteCode } });
  const answers = [];
  if (!Array.isArray(form?.form_fields)) throw Object.assign(new Error('لم يرسل Discord نموذج قوانين السيرفر بصيغة صحيحة.'), { explained: true });
  const fields = form.form_fields.map((field) => {
    if (field.field_type === 'TERMS') return { ...field, response: true };
    if (!field.required) return field;
    if (field.field_type !== 'MULTIPLE_CHOICE') throw Object.assign(new Error('يسأل السيرفر أسئلة تحتاج إجابة مكتوبة منك.'), { explained: true });
    const choice = Array.isArray(field.choices) && field.choices.length ? field.choices[0] : undefined;
    if (choice === undefined) throw Object.assign(new Error('يسأل السيرفر سؤالًا بلا خيارات، ولا يمكن الإجابة عنه تلقائيًا.'), { explained: true });
    answers.push({ question: field.label, answer: choice });
    return { ...field, response: 0 };
  });
  const request = await client.api.guilds(guildId).requests['@me'].put({ data: { version: form.version, form_fields: fields } });
  return { answers, status: request?.application_status };
}

/** Adds to `conditions` what was answered. Returns how Discord took the rules, or null. */
async function meetServerConditions(client, guildId, conditions, { inviteCode, questions = false, rules = false }) {
  const attempt = async (step, work) => {
    try { return await withTimeout(work, MAX_JOIN_WAIT_MS, 'لم يرد Discord في الوقت المحدد'); }
    catch (error) {
      console.warn(`[join] ${step} of server ${guildId} not answered:`, discordErrorDetails(error));
      conditions.problems.push({ step, text: joinFailure(error).text });
      return null;
    }
  };
  if (questions) conditions.answers.push(...await attempt('questions', answerServerQuestions(client, guildId)) || []);
  const sent = rules ? await attempt('rules', acceptServerRules(client, guildId, inviteCode)) : null;
  if (!sent) return null;
  conditions.answers.push(...sent.answers);
  conditions.rulesAccepted = true;
  return sent.status;
}

/** Answers what the server asks of this member, if wanted. Returns what is still missing. */
async function completeMembership(account, client, guild, conditions, { inviteCode, acceptRules, isNew = true, rulesShown = false, features = [] }) {
  const all = [...features, ...guild.features || []];
  const needs = membershipNeeds(guild, all) || (rulesShown ? 'rules' : null);
  const questions = all.includes('GUILD_ONBOARDING') && (isNew || !!needs);
  if (!acceptRules || !(needs || questions)) return needs;
  recordJoinProcess(account, { step: 'member', status: 'running', message: 'جاري قبول القوانين والإجابة عن أسئلة السيرفر...' });
  const status = await meetServerConditions(client, guild.id, conditions, { inviteCode, questions, rules: !!needs });
  if (status === 'SUBMITTED') return 'staff';
  if (status !== 'APPROVED') return needs;
  // Rooms open for the account with this change.
  await waitUntil(() => !membershipNeeds(guild), 3000);
  return null;
}

// The account became a member later: the staff agreed, or the person finished joining
// in the Discord app. The steps that were chosen for after joining follow now.
async function confirmWaitingJoin(account, guild) {
  const join = joinOf(account);
  if (!guild || String(join?.guild?.id || '') !== String(guild.id) || !['pending', 'failed', 'stopped', 'outside'].includes(join.status)) return;
  const conditions = { ...newConditions(), rulesAccepted: join.rulesAccepted === true, answers: [...join.answers || []] };
  // Someone who joins in the Discord app answers there. Only an own request goes on here.
  const acceptRules = join.status === 'pending' && join.wanted?.acceptRules === true;
  const needs = await completeMembership(account, getClient(account), guild, conditions, { inviteCode: join.inviteCode, acceptRules });
  recordJoinProcess(account, { step: 'member', status: 'done', verified: true, needs, error: null, ...conditions, message: needs ? MEMBERSHIP_NEEDS_TEXT[needs] : `تم الدخول الفعلي إلى ${guild.name} وتأكيد العضوية` });
  await runPostJoinSteps(account, { ok: true, verified: true, guild: join.guild }, join.wanted);
}
// The rules were accepted, or the request approved, for an account that is already inside.
function updateMembershipNeeds(account, guild) {
  const join = joinOf(account);
  if (join?.status !== 'done' || !join.needs || String(join.guild?.id || '') !== String(guild?.id) || membershipNeeds(guild)) return;
  recordJoinProcess(account, { needs: null, message: `اكتملت العضوية في ${guild.name}` });
}

async function joinServerForAccount(account, inviteCode, options = {}) {
  const startedAt = Date.now();
  const wanted = wantedSteps(options.postJoin);
  const identity = captureAccountIdentity(account);
  const conditions = newConditions();
  let guildInfo = null;
  let step = 'invite';
  let captchaSolved = false;
  const emitJoinProcess = (nextStep, status, message, extra = {}) => {
    step = nextStep;
    recordJoinProcess(currentIdentityName(identity) || account, { inviteCode: String(inviteCode || ''), guild: guildInfo, step, status, message: String(message || ''), wanted, needs: null, ...conditions, ...extra });
  };
  const failed = (error) => {
    const { text, ...details } = joinFailure(error);
    emitJoinProcess(step, 'failed', text, { ...details, error: text });
    return {
      ok: false, name: account, joined: false, verified: false, captchaSolved, ...details, guild: guildInfo,
      status: isRateLimitFailure(error) ? 429 : httpStatusOf(error) || 400,
      durationMs: Date.now() - startedAt, error: text,
    };
  };

  const opKey = String(account).toLocaleLowerCase();
  if (pendingServerJoins.has(opKey)) {
    return { ok: false, name: account, status: 409, error: 'A server join request is already running for this account' };
  }
  recordJoinProcess(account, { runId: options.runId, inviteCode, step, status: 'running', message: 'جاري تجهيز الطلب وفحص الدعوة...', needs: null, wanted }, { fresh: true });
  const client = getClient(account);
  if (!client) return failed(Object.assign(new Error(`Discord account is not connected: ${account}`), { explained: true, status: 404 }));
  pendingServerJoins.add(opKey);

  try {
    const incomingContext = options.context || options.sessionContext || null;
    if (incomingContext && typeof incomingContext === 'object') {
      applyContextPayloadToAccount(account, incomingContext);
    }
    const invite = options.invite || await resolveInviteCached(client, inviteCode);
    const guildId = String(invite?.guild?.id || '').trim();
    const inviteGuildName = String(invite?.guild?.name || 'Discord server');
    if (!guildId) throw new Error('This invite does not point to a Discord server');
    guildInfo = { id: guildId, name: inviteGuildName };
    const features = invite.guild.features || [];

    const memberResult = async (guild, { rulesShown = false, ...extra }) => {
      guildInfo = { id: guildId, name: String(guild?.name || inviteGuildName) };
      const needs = await completeMembership(currentIdentityName(identity) || account, client, guild, conditions, { inviteCode, acceptRules: wanted.acceptRules, isNew: !extra.alreadyJoined, rulesShown, features });
      // Bit 0: an invite "as a guest" into one voice room.
      const guest = !extra.alreadyJoined && invite.flags?.has?.(1) === true;
      const text = needs ? MEMBERSHIP_NEEDS_TEXT[needs]
        : guest ? 'دخل الحساب ضيفًا، ويخرج من السيرفر عندما يغادر الروم. استخدم رابط دعوة عاديًا ليبقى عضوًا.'
          : extra.alreadyJoined ? 'الحساب موجود مسبقاً في السيرفر' : `تم الدخول الفعلي إلى ${guildInfo.name} وتأكيد العضوية`;
      emitJoinProcess('member', 'done', text, { alreadyJoined: !!extra.alreadyJoined, verified: true, needs, guest });
      return {
        ok: true, name: account, joined: true, verified: true, alreadyJoined: false, captchaSolved, durationMs: Date.now() - startedAt, inviteCode, guild: guildInfo,
        message: needs || guest ? text : extra.alreadyJoined ? 'Account is already a member of this server' : 'Account joined the server and membership was confirmed', ...extra, needs, guest, ...conditions,
      };
    };
    const existingGuild = client.guilds?.cache?.get?.(guildId);
    if (existingGuild) return await memberResult(existingGuild, { alreadyJoined: true, attempts: 0 });
    if (features.includes('INVITES_DISABLED')) throw Object.assign(new Error(INVITES_DISABLED_TEXT), { explained: true });

    // Human-like pause before joining; its pace is set by the simulator.
    await applyHumanStepPause(account, 'joinStep', 900);

    let lastError = null;
    let captchaRequired = false;
    let captchaKey = null;
    let captchaRqtoken = null;
    let captchaSessionId = null;

    for (let attempt = 1; attempt <= TS_JOIN_MAX_ATTEMPTS; attempt += 1) {
      // Pauses and retries can outlive the connection this request started with.
      if (getClient(account) !== client) { lastError = Object.assign(identityChangedError(account), { explained: true }); break; }
      if (options.signal?.aborted) { lastError = Object.assign(new Error('أوقف المستخدم الدخول قبل اكتماله.'), { explained: true }); break; }
      let answer = null;
      try {
        emitJoinProcess('join', 'running', attempt === 1 ? `جاري الدخول إلى ${inviteGuildName}...` : `إعادة محاولة الدخول (${attempt}/${TS_JOIN_MAX_ATTEMPTS})...`, { attempt, captchaRequired, captchaSolved });
        if (client.guilds?.cache?.has?.(guildId)) {
          answer = {}; // Only the answer to the last attempt was lost.
        } else if (captchaKey && typeof client.api?.invites === 'function') {
          const headers = {};
          if (captchaKey) headers['X-Captcha-Key'] = captchaKey;
          if (captchaRqtoken) headers['X-Captcha-Rqtoken'] = captchaRqtoken;
          if (captchaSessionId) headers['X-Captcha-Session-Id'] = captchaSessionId;
          answer = await postDiscordInvite(client, inviteCode, { headers });
        } else {
          answer = await acceptDiscordInvite(client, inviteCode);
        }
      } catch (error) {
        lastError = error;
        const captcha = extractCaptchaPayload(error);
        if (captcha && CAPTCHA_SERVICE_CONFIGURED && attempt < TS_JOIN_MAX_ATTEMPTS) {
          captchaRequired = true;
          captchaSolved = false; // This captcha is not solved yet; a failure now must say so.
          emitJoinProcess('captcha_detected', 'running', 'تم اكتشاف كابتشا — جاري الحل التلقائي...', {
            attempt,
            captchaRequired: true,
            captchaSolved: false,
          });
          try {
            emitJoinProcess('captcha_solving', 'running', `جاري حل الكابتشا (${captcha.service || 'hcaptcha'})...`, {
              attempt,
              captchaRequired: true,
              captchaSolved: false,
            });
            captchaKey = await solveDiscordCaptcha(captcha, account, client);
            captchaRqtoken = captcha.rqtoken || null;
            captchaSessionId = captcha.sessionId || null;
            captchaSolved = true;
            emitJoinProcess('captcha_solved', 'running', 'تم حل الكابتشا بنجاح — جاري إكمال الدخول...', {
              attempt,
              captchaRequired: true,
              captchaSolved: true,
            });
            await applyHumanStepPause(account, 'captchaStep', 1200);
            continue;
          } catch (solveError) {
            console.warn(`[join] CAPTCHA service failed for ${account}:`, redact(solveError?.message || String(solveError)));
            break;
          }
        }
        if (captcha || attempt === TS_JOIN_MAX_ATTEMPTS) break;

        if (isRateLimitFailure(error)) {
          const waitMs = Math.max(1500, discordRetryAfterMs(error) || 4000);
          if (waitMs > MAX_JOIN_WAIT_MS) break;
          emitJoinProcess('join', 'running', `تأخير مؤقت (Rate Limit) — انتظار ${Math.ceil(waitMs / 1000)} ث...`, { attempt });
          if (!await pauseUnlessStopped(waitMs, options.signal)) { lastError = Object.assign(new Error('أوقف المستخدم الدخول قبل اكتماله.'), { explained: true }); break; }
          continue;
        }
        // An answer from Discord is final. Only a request that got none is sent again.
        const status = httpStatusOf(error);
        if ((status && status < 500) || !retryableError(error)) break;
        emitJoinProcess('join', 'running', 'إعادة المحاولة بعد خطأ مؤقت...', { attempt });
        if (!await pauseUnlessStopped(retryDelayWithJitter(attempt - 1, 1000, 12_000), options.signal)) { lastError = Object.assign(new Error('أوقف المستخدم الدخول قبل اكتماله.'), { explained: true }); break; }
        continue;
      }

      // Discord took the request. Whatever follows, it is not sent a second time.
      emitJoinProcess('member', 'running', 'جاري تأكيد العضوية الفعلية في السيرفر...', { attempt, captchaRequired, captchaSolved });
      // A server without a preview does not arrive before the join request is accepted;
      // Discord then leaves out whether the member is new.
      const rulesShown = answer?.show_verification_form === true;
      const needsRequest = rulesShown && answer.new_member === undefined;
      const request = needsRequest && wanted.acceptRules ? await meetServerConditions(client, guildId, conditions, { inviteCode, rules: true }) : null;
      const guild = await waitForServer(client, guildId, needsRequest && request !== 'APPROVED' ? 2500 : 8000);
      if (guild) return await memberResult(guild, { attempts: attempt, rulesShown: rulesShown && !conditions.rulesAccepted });
      const needs = request === 'SUBMITTED' ? 'staff' : request !== 'APPROVED' && (rulesShown || features.includes('MEMBER_VERIFICATION_MANUAL_APPROVAL')) ? 'approval' : null;
      const text = needs === 'staff' ? MEMBERSHIP_NEEDS_TEXT.staff
        : needs ? 'هذا السيرفر لا يضيف العضو مباشرة. أكمل طلب الانضمام بهذا الحساب في تطبيق Discord؛ تتحدث الحالة هنا تلقائيًا بعد قبوله.'
          : 'قبل Discord الدعوة ولم يصل تأكيد العضوية بعد. تتحدث الحالة هنا تلقائيًا عند وصوله.';
      emitJoinProcess('member', 'pending', text, { verified: false, needs });
      return { ok: true, name: account, joined: false, verified: false, alreadyJoined: false, captchaSolved, attempts: attempt, durationMs: Date.now() - startedAt, inviteCode, guild: guildInfo, needs, message: text, ...conditions };
    }
    return failed(lastError);
  } catch (error) {
    return failed(error);
  } finally {
    pendingServerJoins.delete(opKey);
  }
}

// --- Several accounts ----------------------------------------------------------
// One after another and on the server: the page only follows the live events, so
// it can be closed meanwhile. An account that Discord refuses does not stop the others,
// however many there are; the owner can stop the run.
function startServerJoins(accountNames, { inviteCode, invite, context, postJoin, cooldownMs }) {
  const guild = { id: String(invite.guild.id), name: String(invite.guild.name || 'Discord server') };
  const wanted = wantedSteps(postJoin);
  const run = { id: crypto.randomUUID(), active: true, stopping: false, guild, total: accountNames.length, done: 0, current: null, nextAt: null, cooldownMs };
  const changed = () => emitLive('join.run', { run: { ...run } });
  joinRun = run;
  const stop = new AbortController();
  joinRunStop = stop;
  // The accounts of this run come first in the list, in their order.
  const earlier = [...joinProcesses.values()].filter((join) => !accountNames.some((name) => joinOf(name) === join));
  joinProcesses.clear();
  const queue = accountNames.map((name) => {
    recordJoinProcess(name, { runId: run.id, inviteCode, guild, step: 'invite', status: 'waiting', message: '', needs: null, wanted }, { fresh: true });
    return { name, identity: captureAccountIdentity(name) };
  });
  for (const join of earlier) joinProcesses.set(join.account.toLocaleLowerCase(), join);
  changed();

  const work = async () => {
    let requested = false;
    for (const { name: requestedName, identity } of queue) {
      const nameNow = () => currentIdentityName(identity) || requestedName;
      if (requested && joinOf(nameNow())) {
        run.current = nameNow();
        await coolDown(run, changed, stop.signal);
      }
      const name = nameNow();
      if (run.stopping) { recordJoinProcess(name, { status: 'stopped' }); continue; }
      if (!joinOf(name)) { run.done += 1; continue; } // The account was removed meanwhile.
      run.current = name;
      changed();
      const result = await joinServerForAccount(name, inviteCode, { invite, context, postJoin, runId: run.id, signal: stop.signal });
      if (result.verified) await runPostJoinSteps(name, result, postJoin, identity);
      requested = !result.alreadyJoined;
      run.done += 1;
    }
  };
  work().catch((error) => console.error('[join] run failed:', redact(error?.message || error))).finally(() => {
    Object.assign(run, { active: false, current: null });
    if (joinRunStop === stop) joinRunStop = null;
    changed();
  });
  return run;
}
app.get('/api/ts/joins', (_req, res) => ok(res, { run: joinRun, processes: [...joinProcesses.values()] }));
app.post('/api/ts/joins/stop', (_req, res) => {
  if (joinRun?.active) { joinRun.stopping = true; joinRunStop?.abort(); emitLive('join.run', { run: { ...joinRun } }); }
  return ok(res, { run: joinRun });
});
app.post('/api/ts/joins/clear', (_req, res) => {
  for (const [key, join] of joinProcesses) if (!['running', 'waiting'].includes(join.status)) joinProcesses.delete(key);
  if (!joinRun?.active) joinRun = null;
  return ok(res, { run: joinRun, processes: [...joinProcesses.values()] });
});

app.get('/api/accounts/:account/session-context', (req, res) => {
  const account = String(req.params?.account || '').trim();
  if (!account) return fail(res, new Error('account is required'), 400);
  const context = sanitizeContextSummaryForAccount(account);
  if (!context) return fail(res, new Error('Session context store unavailable'), 503);
  return ok(res, { account, context });
});

app.put('/api/accounts/:account/session-context', (req, res) => {
  const account = String(req.params?.account || '').trim();
  if (!account) return fail(res, new Error('account is required'), 400);
  if (pendingServerJoins.has(account.toLocaleLowerCase())) return fail(res, new Error('الحساب ينفذ عملية دخول الآن؛ عدّل بيانات الجلسة بعد انتهائها'), 409);
  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const context = applyContextPayloadToAccount(account, payload);
  if (!context) return fail(res, new Error('Session context store unavailable'), 503);
  return ok(res, { account, context });
});

app.post('/api/ts/join-server', async (req, res) => {
  try {
    const account = String(req.body?.account || req.body?.name || req.body?.email || '').trim();
    if (!account) return fail(res, new Error('account is required'), 400);
    const inviteCode = parseDiscordInviteCode(req.body?.inviteUrl || req.body?.inviteCode);
    const context = req.body?.context && typeof req.body.context === 'object' ? req.body.context : null;
    const identity = captureAccountIdentity(account);
    const result = await joinServerForAccount(account, inviteCode, { context, postJoin: req.body?.postJoin });
    const contextSummary = sanitizeContextSummaryForAccount(account);
    if (!result.ok) return fail(res, new Error(result.error), result.status || 400, { ...result, context: contextSummary });
    const postJoin = await runPostJoinSteps(account, result, req.body?.postJoin, identity);
    return ok(res, { ...result, postJoin, context: contextSummary });
  } catch (error) {
    return fail(res, new Error(discordErrorDetails(error, 'Discord invite join failed')), httpStatusOf(error) || 400);
  }
});

app.post('/api/ts/join-server-bulk', async (req, res) => {
  const inviteCode = (() => {
    try { return parseDiscordInviteCode(req.body?.inviteUrl || req.body?.inviteCode); }
    catch (error) { return error; }
  })();
  if (inviteCode instanceof Error) return fail(res, inviteCode, 400);
  const accountNames = cleanAccounts(req.body?.accounts);
  if (!accountNames.length) return fail(res, new Error('Select at least one connected account'), 400);

  const connected = accountNames.map((name) => getClient(name)).filter(Boolean);
  if (!connected.length) return fail(res, new Error('None of the selected accounts is connected'), 404);

  let invite;
  try { invite = await resolveInviteWithAny(connected, inviteCode); }
  catch (error) {
    return fail(res, new Error(discordErrorDetails(error, 'Unable to resolve Discord invite')), httpStatusOf(error) || 400);
  }

  const context = req.body?.context && typeof req.body.context === 'object' ? req.body.context : null;
  if (req.body?.background === true) {
    if (!invite?.guild?.id) return fail(res, new Error('This invite does not point to a Discord server'), 400);
    if (invite.guild.features?.includes('INVITES_DISABLED')) return fail(res, new Error(INVITES_DISABLED_TEXT), 400);
    if (joinRun?.active) return fail(res, new Error('يعمل دخول سيرفر آخر الآن. انتظر انتهاءه أو أوقفه.'), 409);
    return ok(res, { inviteCode, run: startServerJoins(accountNames, { inviteCode, invite, context, postJoin: req.body?.postJoin, cooldownMs: cooldownMsOf(req.body?.cooldownSeconds) }) });
  }
  const concurrency = Math.max(1, Math.min(TS_JOIN_CONCURRENCY, Number(req.body?.concurrency || TS_JOIN_CONCURRENCY)));
  const results = await mapWithConcurrency(accountNames, concurrency, async (name) => {
    await applyHumanStepPause(name, 'joinQueue', 600);
    const identity = captureAccountIdentity(name);
    const item = await joinServerForAccount(name, inviteCode, { invite, context, postJoin: req.body?.postJoin });
    const postJoin = await runPostJoinSteps(name, item, req.body?.postJoin, identity);
    return { ...item, postJoin, context: sanitizeContextSummaryForAccount(name) };
  });

  const stats = {
    total: results.length,
    joined: results.filter((r) => r.ok && r.joined && !r.alreadyJoined).length,
    alreadyJoined: results.filter((r) => r.ok && r.alreadyJoined).length,
    verified: results.filter((r) => r.ok && r.verified).length,
    captchaSolved: results.filter((r) => r.captchaSolved).length,
    failed: results.filter((r) => !r.ok).length,
  };
  return ok(res, { inviteCode, guild: { id: String(invite.guild?.id || ''), name: String(invite.guild?.name || 'Discord server') }, results, summary: stats });
});

app.post('/api/ts/check-membership', async (req, res) => {
  const inviteCode = (() => {
    try { return parseDiscordInviteCode(req.body?.inviteUrl || req.body?.inviteCode); }
    catch (error) { return error; }
  })();
  if (inviteCode instanceof Error) return fail(res, inviteCode, 400);
  const accountNames = cleanAccounts(req.body?.accounts);
  if (!accountNames.length) return fail(res, new Error('Select at least one connected account'), 400);
  const connected = accountNames.map((name) => getClient(name)).filter(Boolean);
  if (!connected.length) return fail(res, new Error('None of the selected accounts is connected'), 404);

  let invite;
  try { invite = await resolveInviteWithAny(connected, inviteCode); }
  catch (error) {
    return fail(res, new Error(discordErrorDetails(error, 'Unable to resolve Discord invite')), httpStatusOf(error) || 400);
  }
  const guildId = String(invite?.guild?.id || '').trim();
  if (!guildId) return fail(res, new Error('This invite does not point to a Discord server'), 400);

  const results = await mapWithConcurrency(accountNames, TS_CHECK_CONCURRENCY, async (name) => {
    const client = getClient(name);
    if (!client) return { name, ok: false, error: 'Account is not connected' };
    if (pendingServerJoins.has(name.toLocaleLowerCase())) {
      return { name, ok: false, error: 'A server join is currently running for this account' };
    }
    try {
      let guild = client.guilds?.cache?.get?.(guildId) || null;
      if (!guild) {
        const guilds = await client.guilds.fetch();
        guild = guilds?.get?.(guildId) || client.guilds?.cache?.get?.(guildId) || null;
      }
      const member = Boolean(guild);
      const needs = membershipNeeds(guild);
      const known = String(joinOf(name)?.guild?.id || '') === guildId ? joinOf(name) : null;
      if (member && known?.status === 'done') updateMembershipNeeds(name, guild);
      else if (member && known) await confirmWaitingJoin(name, guild);
      // Why it is not a member stays visible: refused, stopped, or waiting for the staff.
      else if (!known || known.status === 'done') {
        recordJoinProcess(name, {
          inviteCode, guild: { id: guildId, name: String(guild?.name || invite.guild?.name || 'Discord server') }, alreadyJoined: member,
          step: 'member', status: member ? 'done' : 'outside', needs, message: needs ? MEMBERSHIP_NEEDS_TEXT[needs] : '',
        }, { fresh: true });
      }
      return {
        name,
        ok: true,
        member,
        needs,
        skipped: member,
        status: member ? 'already_member' : 'not_member',
        guild: { id: guildId, name: String(guild?.name || invite.guild?.name || 'Discord server') },
        message: member ? 'Already a member — skipped' : 'Not a member — no join was attempted',
      };
    } catch (error) {
      return { name, ok: false, error: discordErrorDetails(error, 'Membership check failed') };
    }
  });

  const stats = {
    total: results.length,
    members: results.filter((item) => item.ok && item.member).length,
    notMembers: results.filter((item) => item.ok && !item.member).length,
    failed: results.filter((item) => !item.ok).length,
  };
  return ok(res, {
    inviteCode,
    guild: { id: guildId, name: String(invite.guild?.name || 'Discord server') },
    results,
    summary: stats,
  });
});

app.post('/api/discord/connect', async (req, res) => {
  const release = await acquireAutomationCommandLock(TIMED_ROOM_LIFECYCLE_LOCK);
  if (timedRoomOverride) { release(); return fail(res, new Error('الاتصال بحسابات جديدة متوقف أثناء أمر time؛ أنهِه أولًا'), 409); }
  if (isReservedAccountName(req.body?.name)) { release(); return fail(res, new Error(RESERVED_ACCOUNT_NAME_MESSAGE), 400); }
  const reservation = reserveAccountConnectSlots(1);
  if (!reservation.accepted) { release(); return fail(res, new Error(reservation.message), 402, { accountLimit: limit, suggestedLimit: limit + 10 }); }
  try {
    const result = await connectOneWithRetry(req.body?.token, req.body?.name);
    const limitReached = clients.size >= limit;
    return ok(res, { ...result, limitReached, ...(limitReached ? { accountLimit: limit, suggestedLimit: limit + 10, limitMessage: accountLimitMessage() } : {}) });
  }
  catch (error) { return fail(res, error, 400); }
  finally { releaseAccountConnectSlots(reservation.reserved); release(); }
});
app.post('/api/discord/connect-bulk', async (req, res) => {
  const items = Array.isArray(req.body?.accounts) ? req.body.accounts.slice(0, 500) : [];
  if (!items.length) return fail(res, new Error('accounts must contain at least one token'), 400);
  const release = await acquireAutomationCommandLock(TIMED_ROOM_LIFECYCLE_LOCK);
  if (timedRoomOverride) { release(); return fail(res, new Error('الاتصال بحسابات جديدة متوقف أثناء أمر time؛ أنهِه أولًا'), 409); }
  const reservation = reserveAccountConnectSlots(items.length);
  const acceptedItems = items.slice(0, reservation.accepted);
  const blockedItems = items.slice(reservation.accepted);
  if (!acceptedItems.length) { release(); return fail(res, new Error(reservation.message), 402, { accountLimit: limit, suggestedLimit: limit + 10 }); }
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < acceptedItems.length) {
      const index = cursor++;
      const item = acceptedItems[index] || {};
      if (isReservedAccountName(item.name)) {
        results[index] = { ok: false, name: item.name, error: RESERVED_ACCOUNT_NAME_MESSAGE };
        continue;
      }
      results[index] = await connectOneWithRetry(item.token, item.name)
        .then((result) => ({ ok: true, ...result }))
        .catch((error) => ({ ok: false, name: item.name || `bulk-${index + 1}`, error: error.message }));
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(ACCOUNT_CONNECT_CONCURRENCY, acceptedItems.length) }, worker));
    for (let index = 0; index < blockedItems.length; index += 1) {
      const item = blockedItems[index] || {};
      results[acceptedItems.length + index] = { ok: false, name: item.name || `bulk-${acceptedItems.length + index + 1}`, error: reservation.message, code: 'ACCOUNT_LIMIT' };
    }
    const limitReached = clients.size >= limit;
    return ok(res, { results, summary: summary(results), accountLimit: limit, suggestedLimit: limit + 10, limitReached, ...(limitReached ? { limitMessage: accountLimitMessage() } : {}) });
  } finally { releaseAccountConnectSlots(reservation.reserved); release(); }
});
// Tries a saved account that is offline at once, with the token that is kept. The
// server never tries it by itself when Discord wanted a verification first.
app.post('/api/discord/reconnect', async (req, res) => {
  const release = await acquireAutomationCommandLock(TIMED_ROOM_LIFECYCLE_LOCK);
  let reserved = 0;
  try {
    const name = findCaseInsensitiveKey(savedAccountRecords, String(req.body?.account || '').trim());
    if (!name) return fail(res, new Error('This account is not saved on the server'), 404);
    if (clients.has(name)) return ok(res, { name, alreadyConnected: true });
    if (timedRoomOverride) return fail(res, new Error('الاتصال بحسابات جديدة متوقف أثناء أمر time؛ أنهِه أولًا'), 409);
    const limitLeftMs = loginLimitLeftMs(name);
    if (limitLeftMs > 0) return fail(res, new Error(connectionFailureMessage({ status: 429, retryAfterMs: limitLeftMs }, { saved: true })), 409);
    const reservation = reserveAccountConnectSlots(1);
    if (!reservation.accepted) return fail(res, new Error(reservation.message), 402, { accountLimit: limit, suggestedLimit: limit + 10 });
    reserved = reservation.reserved;
    return ok(res, await connectOneWithRetry(savedAccountRecords.get(name).token, name));
  }
  catch (error) { return fail(res, error, 400); }
  finally { releaseAccountConnectSlots(reserved); release(); }
});
async function disconnectAccountFromSelfCommand(name, requesterId) {
  const accountName = String(name || '');
  const entry = clients.get(accountName);
  const accountId = String(entry?.client?.user?.id || '');
  const matchingAccounts = [...clients.entries()].filter(([, candidate]) => String(candidate?.client?.user?.id || '') === String(requesterId || ''));
  if (!entry?.client || !requesterId || accountId !== String(requesterId) || matchingAccounts.length !== 1) {
    return { ok: false, error: 'disconnect is allowed only from the uniquely connected account itself' };
  }
  if (timedRoomAccountLocked(accountName)) {
    const restored = await finishTimedRoomOverride('account-self-disconnect');
    logPlayingCommand('self_disconnect_ended_timed_override', {
      account: accountName, ok: !!restored?.ok, failures: restored?.skipped?.length || 0,
    }, restored?.ok ? 'info' : 'warn');
  }
  if (typeof entry.client.destroy !== 'function') {
    return { ok: false, error: 'Could not close this account connection: destroy is unavailable' };
  }
  try {
    await entry.client.destroy();
    if (entry.client.ws && entry.client.ws.destroyed !== true) {
      throw new Error('Discord WebSocket did not confirm destruction');
    }
  }
  catch (error) {
    const message = redact(error?.message || error).slice(0, 500);
    logPlayingCommand('self_disconnect_destroy_failed', { account: accountName, accountId, error: message }, 'error');
    return { ok: false, error: `Could not close this account connection: ${message}` };
  }
  removeAccount(accountName, 'discord-self-command');
  logPlayingCommand('account_self_disconnected', { account: accountName, accountId, source: 'discord-command' });
  return { ok: true, name: accountName };
}
// For good, from the page and from everything that is saved. The accounts themselves stay
// as they are on Discord: this only closes the connection.
app.post('/api/accounts/removal/open', (req, res) => {
  if (openByPassword(req, res, REMOVAL_COOKIE)) ok(res, { openForMs: PASSWORD_OPEN_MS });
});
app.post('/api/accounts/removal', (req, res) => {
  if (req.authRole !== 'owner') return fail(res, new Error('Owner access required'), 403);
  if (!isOpenByPassword(req, REMOVAL_COOKIE)) return fail(res, new Error('Enter the password for removing accounts first'), 403);
  const names = cleanAccounts(req.body?.accounts);
  if (!names.length) return fail(res, new Error('حدد حساباً واحداً على الأقل'), 400);
  const results = names.map((name) => {
    if (!clients.has(name) && !savedAccountRecords.has(name)) return { name, ok: false, error: 'This account is not saved on the server' };
    try {
      const client = clients.get(name)?.client;
      removeAccount(name, 'dashboard');
      Promise.resolve(client?.destroy?.()).catch(() => {});
      console.log(`[accounts] removed ${name}: chosen by the owner in the page`);
      return { name, ok: true };
    } catch (error) { return { name, ok: false, error: redact(error?.message || error) }; }
  });
  // Otherwise the next start would bring them back.
  return ok(res, { results, summary: summary(results), saved: persistConnectedAccounts() });
});
// The old addresses knew no password.
function rejectWebDisconnect(_req, res) {
  return fail(res, new Error('Accounts are removed with /api/accounts/removal, after its password'), 403);
}
app.post('/api/discord/disconnect', rejectWebDisconnect);
app.post('/api/discord/disconnect-bulk', rejectWebDisconnect);
app.post('/api/discord/disconnect-all', rejectWebDisconnect);

app.get('/api/voice/guilds', (req, res) => {
  const requested = String(req.query?.account || '').trim();
  return ok(res, { guilds: buildVoiceGuildCatalog(requested) });
});
app.get('/api/voice/sessions', (req, res) => {
  return ok(res, { sessions: buildVoiceSessionSnapshots() });
});
app.get('/api/voice/media-logs', (_req, res) => {
  try {
    return ok(res, { logs: readEventLog(MEDIA_LOG_FILE, 200) });
  } catch (error) { return fail(res, new Error(`Unable to read media logs: ${error.message}`), 500); }
});
app.get('/api/voice/media-outcomes', (_req, res) => ok(res, { outcomes: mediaOutcomes.toReversed() }));
app.get('/api/voice/media-queue', (_req, res) => ok(res, { queue: mediaQueueSnapshot() }));
app.get('/api/voice/target-accounts', (req, res) => {
  const guildId = String(req.query?.guildId || '').trim();
  const channelId = String(req.query?.channelId || '').trim();
  if (!guildId || !channelId) return fail(res, new Error('guildId and channelId are required'), 400);
  const accounts = [...clients.entries()].map(([name, entry]) => {
    const user = entry.client?.user;
    const guild = entry.client?.guilds?.cache?.get?.(guildId);
    const channel = guild?.channels?.cache?.get?.(channelId);
    const member = guild?.members?.cache?.get?.(user?.id);
    const session = voiceSessions.get(sessionKey(name, guildId));
    let reason = null;
    let available = true;
    if (!guild) { available = false; reason = 'الحساب ليس عضوًا في هذا السيرفر'; }
    else if (!channel || !isVoiceChannel(channel)) { available = false; reason = 'الروم غير موجود لهذا الحساب'; }
    else {
      const target = validateTarget(entry.client, guildId, channelId);
      if (!canJoin(channel, guild.members?.me || user?.id)) reason = 'لا يملك صلاحية دخول الروم';
      else if (!target.ok && Number(channel.userLimit) > 0) reason = `الروم ممتلئ (${channel.members?.size || 0}/${channel.userLimit})`;
      else reason = timedRoomConflict([name], guildId, channelId, true);
      available = !reason;
    }
    return { name, username: user?.tag || user?.username || name, nickname: member?.displayName || user?.globalName || user?.username || name, id: user?.id || null, avatar: user?.displayAvatarURL?.({ size: 64 }) || null, available, reason, current: session ? { channelId: session.channelId, channelName: guild?.channels?.cache?.get?.(session.channelId)?.name || session.channelId, selfMute: !!session.selfMute, selfDeaf: !!session.selfDeaf, selfVideo: !!session.selfVideo, selfStream: !!session.selfStream } : null };
  });
  return ok(res, { guildId, channelId, accounts });
});
app.get('/api/voice/rotations', (_req, res) => ok(res, { rotations: [...rotations.values()].map(({ timer, ...item }) => item) }));
app.get('/api/voice/state-cycles', (_req, res) => ok(res, { cycles: [...stateCycles.values()].map(({ timer, ...item }) => item) }));
app.get('/api/playing/sessions', (_req, res) => ok(res, { sessions: [...playingSessions.values()].map(({ timer, ...item }) => item), active: [...playingSessions.values()].filter((item) => item.active).length }));
app.get('/api/playing/channels', (req, res) => {
  const selectedGuild = String(req.query?.guildId || '').trim();
  return ok(res, buildPlayingChannelCatalog(selectedGuild));
});
app.get('/api/playing/events', (_req, res) => ok(res, { events: readPlayingEvents() }));
app.post('/api/playing/preview', (req, res) => { const steps = cleanPlayingSteps(req.body?.steps); if (!steps.length) return fail(res, new Error('At least one complete action is required'), 400); return ok(res, { preview: steps.map((step, index) => ({ order: index + 1, button: step.button, phrase: step.phrase || null, messageId: step.messageId || 'auto-detect', customId: step.customId || 'auto-detect' })) }); });
app.post('/api/playing/save', async (req, res) => {
  const account = String(req.body?.account || '').trim();
  const channelId = String(req.body?.channelId || '').trim();
  const channelName = String(req.body?.channelName || '').trim().slice(0, 120);
  const guildId = String(req.body?.guildId || '').trim().slice(0, 40);
  const scenarioName = String(req.body?.scenarioName || 'Playing scenario').trim().slice(0, 100) || 'Playing scenario';
  const steps = cleanPlayingSteps(req.body?.steps);
  const intervalMs = playingIntervalMs(req.body?.intervalMs);
  if (!account || !channelId || steps.length < 1) return fail(res, new Error('account, channelId and at least one button action are required'), 400);
  const entry = clients.get(account);
  if (!entry) return fail(res, new Error('Account is not connected'), 400);
  const channel = await entry.client.channels?.fetch?.(channelId).catch?.(() => null);
  if (!channel?.messages?.fetch) return fail(res, new Error(`Account "${account}" cannot access the selected text room`), 400);
  if (clients.get(account) !== entry) return fail(res, identityChangedError(account), 409);
  const existing = playingSessions.get(account);
  const wasActive = !!existing?.active;
  const nextRunToken = Number(existing?.runToken || 0) + 1;
  if (existing) { existing.active = false; existing.runToken = nextRunToken; clearTimeout(existing.timer); existing.timer = null; }
  const session = { version: PLAYING_SETUP_VERSION, account, scenarioName, guildId: guildId || existing?.guildId || '', channelId, channelName: channelName || channelId, steps, intervalMs, currentIndex: existing?.currentIndex || 0, active: wasActive, status: wasActive ? 'running' : (existing?.status || 'saved'), runToken: nextRunToken, createdAt: existing?.createdAt || Date.now(), updatedAt: Date.now() };
  if (existing) session.lastAction = existing.lastAction;
  // With the same buttons (another phrase or interval) it goes on after the last one
  // that was pressed. Otherwise saving would press that button a second time.
  const buttonsOf = (items) => JSON.stringify((items || []).map((step) => [step.button, step.customId || '']));
  if (existing?.channelId === channelId && buttonsOf(existing.steps) === buttonsOf(steps)) {
    session.lastActionKey = existing.lastActionKey;
    session.lastActionAt = existing.lastActionAt;
    session.lastMessageId = existing.lastMessageId;
  }
  playingSessions.set(account, session); if (session.active) schedulePlaying(session); persistPlayingSessions();
  return ok(res, { session: { ...session, timer: undefined } });
});
app.post('/api/playing/start', (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  const accountDelayMs = Math.max(0, Math.min(600000, Number(req.body?.accountDelayMs) || 0));
  if (!accounts.length) return fail(res, new Error('Select at least one account'), 400);
  const results = accounts.map((account, index) => { const session = playingSessions.get(account); if (!session) return { account, ok: false, error: 'Save a Playing setup for this account first' }; if (session.active) return { account, ok: true, alreadyActive: true }; startPlayingSession(session, accountDelayMs * index); return { account, ok: true, startDelayMs: session.startDelayMs }; });
  persistPlayingSessions(); return ok(res, { results, sessions: [...playingSessions.values()].map(({ timer, ...item }) => item) });
});
app.post('/api/playing/add-accounts', async (req, res) => {
  const sourceAccount = String(req.body?.sourceAccount || '').trim();
  const accounts = cleanAccounts(req.body?.accounts);
  if (!sourceAccount || !accounts.length) return fail(res, new Error('sourceAccount and at least one account are required'), 400);
  const result = await addPlayingAccounts(sourceAccount, accounts);
  if (!result.ok) return fail(res, new Error(result.error || 'No accounts were added'), 400, { results: result.results || [] });
  return ok(res, { ...result, sessions: [...playingSessions.values()].map(({ timer, ...item }) => item) });
});
app.post('/api/playing/stop', (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  if (!accounts.length) return fail(res, new Error('Select at least one account'), 400);
  return ok(res, { results: accounts.map((account) => ({ account, ok: stopPlayingSession(account), alreadyStopped: !playingSessions.has(account) })) });
});
app.post('/api/playing/emergency-stop', (_req, res) => { const accounts = [...playingSessions.keys()]; accounts.forEach((account) => stopPlayingSession(account, 'emergency-stop')); logPlayingEvent('emergency-stop', { accounts }); return ok(res, { stopped: accounts.length }); });
app.post('/api/playing/delete', (req, res) => {
  const account = String(req.body?.account || '').trim();
  if (!account) return fail(res, new Error('account is required'), 400);
  stopPlayingSession(account); playingSessions.delete(account); persistPlayingSessions(); return ok(res);
});

// Joins made by hand (join, join-all, distribute-random). They hold until the
// next step of a running rotation; the result says when that is. An account that
// is in a room already keeps its state, also a camera or Go Live, unless the
// request asks for another one.
async function joinRoomByHand(name, guildId, channelId, { selfMute, selfDeaf } = {}) {
  // Choosing mute or deafen on entry also replaces the current cycle state.
  if (selfMute || selfDeaf) holdStateCyclesAfterManualState(name);
  const keepVoiceFlags = selfMute === undefined && selfDeaf === undefined;
  const flags = keepVoiceFlags ? { keepVoiceFlags } : { selfMute: selfMute === true, selfDeaf: selfDeaf === true };
  const result = await withResultRetry(() => moveAccount(name, guildId, channelId, { ...flags, byHand: true }));
  if (!result.ok) return result;
  const rotationNextAt = holdRotationsAfterManualMove(name, channelId);
  return rotationNextAt === null ? result : { ...result, rotationNextAt };
}
app.post('/api/voice/join', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  const { guildId, channelId, selfMute, selfDeaf } = req.body || {};
  if (!accounts.length || !guildId || !channelId) return fail(res, new Error('accounts, guildId and channelId are required'), 400);
  if ([selfMute, selfDeaf].some((value) => value !== undefined && typeof value !== 'boolean')) return fail(res, new Error('Mute values must be boolean'), 400);
  const release = await acquireAutomationCommandLocks(accounts);
  try {
    const conflict = timedRoomConflict(accounts, guildId, channelId, true);
    if (conflict) return fail(res, new Error(conflict), 409);
    const results = await mapWithConcurrency(accounts, 8, (name) => joinRoomByHand(name, guildId, channelId, { selfMute, selfDeaf }));
    emitLive('operation.completed', { operation: 'join', results, summary: summary(results) });
    return ok(res, { results, summary: summary(results) });
  } finally { release(); }
});
async function requestVoiceLeave(name, guildId) {
  const allowMedia = goAheadOfMediaStart(name);
  return withAccountLock(name, async () => {
    const mediaKind = allowMedia();
    const client = getClient(name);
    if (!client) return { name, ok: false, error: 'Account is not connected' };
    const key = sessionKey(name, guildId);
    const pending = pendingVoiceLeaves.get(key);
    const shard = getGatewayShard(client);
    const gatewayReady = !!shard && shard.status === 0;
    // With a live Gateway Discord's own state decides; a saved session only
    // counts while that state is unknown.
    const current = (gatewayReady ? confirmedVoiceState(client, guildId) : readGatewayVoiceState(client, guildId)) || voiceSessions.get(key);
    // A manual leave only removes the current room session. Keep the account
    // in its active rotation so the next tick can join it again.
    if (!current?.channelId) {
      if (pending && !gatewayReady) return { name, ok: true, deferred: true, pendingGateway: true, guildId, channelId: pending.channelId, voiceState: pending.voiceState };
      clearPendingVoiceLeave(name, guildId);
      removeSessionsForAccount(name, guildId);
      return { name, ok: true, alreadyLeft: true, guildId };
    }
    const channelId = String(current.channelId);
    const voiceState = { ...normalizeVoiceState(current), ...(mediaKind && mediaFlags(mediaKind)) };
    const queueUntilReconnected = (event, details) => {
      disconnectPrimaryVoiceLocally(client);
      queuePendingVoiceLeave(name, guildId, channelId, voiceState);
      removeSessionsForAccount(name, guildId);
      logMediaEvent('info', event, { account: name, guildId, channelId, ...details });
      return { name, ok: true, deferred: true, pendingGateway: true, guildId, channelId, voiceState };
    };
    // Stop only local media resources here. `leaveVoice: true` used to invoke
    // Streamer.leaveVoice() as a second Gateway operation, which failed when
    // the Gateway was disconnected and could race the explicit OP4 below.
    stopSyntheticStream(name, { silent: true });
    if (!gatewayReady) return queueUntilReconnected('voice.leave_queued_gateway_not_ready', { gatewayStatus: shard?.status ?? null });
    clearPendingVoiceLeave(name, guildId);
    // A lost event must not turn into "still in the room": ask once more.
    let result = await sendVoiceOpConfirmed(client, guildId, null, {}, 2500);
    if (!result.ok && getGatewayShard(client)?.status === 0) result = await sendVoiceOpConfirmed(client, guildId, null, {}, 2500);
    if (result.ok) {
      disconnectPrimaryVoiceLocally(client);
      removeSessionsForAccount(name, guildId);
      return { name, ok: true, guildId, channelId, voiceState };
    }
    if (/Gateway not ready|No active gateway shard/i.test(String(result.error || ''))) return queueUntilReconnected('voice.leave_queued_gateway_race', { error: result.error });
    return { name, ok: false, guildId, channelId, voiceState, error: result.error || 'Discord did not confirm leaving the voice room' };
  });
}
// Every server in which the account is, was last seen, or still has to leave.
// The one it is in right now comes first.
function voiceGuildIds(name) {
  const guildIds = new Set();
  const room = currentVoiceRoom(getClient(name));
  if (room) guildIds.add(room.guildId);
  for (const item of [...voiceSessions.values(), ...pendingVoiceLeaves.values()]) {
    if (item.name === name && item.guildId) guildIds.add(String(item.guildId));
  }
  return [...guildIds];
}
async function leaveCurrentVoiceRoom(name) {
  if (!getClient(name)) return { name, ok: false, error: 'Account is not connected' };
  const guildIds = voiceGuildIds(name);
  if (!guildIds.length) return { name, ok: true, alreadyLeft: true };
  const results = [];
  for (const guildId of guildIds) results.push(await requestVoiceLeave(name, guildId));
  return results.find((result) => !result.ok) || results.find((result) => !result.alreadyLeft) || results[0];
}
app.post('/api/voice/leave', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  // Without a server the account leaves the room it is in, wherever that is.
  const guildId = String(req.body?.guildId || '');
  if (!accounts.length) return fail(res, new Error('accounts are required'), 400);
  // Leaving stays idempotent and fast; if Discord is disconnected, return a
  // queued status immediately and retry with bounded backoff after reconnect.
  const release = await acquireAutomationCommandLocks(accounts);
  try {
    const conflict = timedRoomConflict(accounts, guildId);
    if (conflict) return fail(res, new Error(conflict), 409);
    const results = await mapWithConcurrency(accounts, 12, async (name) => {
      const result = await (guildId ? requestVoiceLeave(name, guildId) : leaveCurrentVoiceRoom(name));
      const rotationNextAt = result.ok ? holdRotationsAfterManualMove(name) : null;
      return rotationNextAt === null ? result : { ...result, rotationNextAt };
    });
    emitLive('operation.completed', { operation: 'leave', results, summary: summary(results) });
    return ok(res, { results, summary: summary(results) });
  } finally { release(); }
});
app.post('/api/voice/state', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  // Without a server the state applies wherever the account is right now.
  const { selfMute, selfDeaf, selfVideo, selfStream } = req.body || {};
  const requestedGuildId = String(req.body?.guildId || '');
  if (!accounts.length) return fail(res, new Error('accounts are required'), 400);
  for (const value of [selfMute, selfDeaf, selfVideo, selfStream]) if (value !== undefined && typeof value !== 'boolean') return fail(res, new Error('Voice state values must be boolean'), 400);
  if (selfDeaf === true && (selfVideo === true || selfStream === true)) return fail(res, new Error('Video or screen share cannot be enabled while deafened'), 400);
  const operationId = crypto.randomUUID();
  const operation = { id: operationId, pending: true, createdAt: Date.now(), result: null };
  voiceStateOperations.set(operationId, operation);
  const requestedState = {
    selfMute,
    selfDeaf,
    selfVideo,
    selfStream,
  };
  setImmediate(async () => {
    try {
      const results = await mapWithConcurrency(accounts, 8, async (name) => {
        // Accounts in a room rotation are included: a rotation decides the room,
        // and keeps the mode chosen here when it moves the account.
        const result = await withResultRetry(async () => {
          const allowMedia = replacesMediaStart(name, requestedState) ? goAheadOfMediaStart(name) : () => {};
          await waitForRoomMoves(name);
          return withAccountLock(name, async () => {
            allowMedia();
            const guildId = requestedGuildId || voiceGuildIds(name)[0];
            if (!guildId) return { name, ok: false, error: 'Account is not currently in a voice channel' };
            if (requestedState.selfVideo !== undefined || requestedState.selfStream !== undefined) clearPrimaryMediaFailure(name);
            return executeQuickVoiceControlForAccount(name, guildId, requestedState, { operationType: 'state' });
          });
        });
        if (result.ok) holdStateCyclesAfterManualState(name);
        emitLive('operation.account.updated', { operation: 'state', operationId, result });
        return result;
      });
      operation.result = { results, summary: summary(results) };
    } catch (error) {
      const results = accounts.map((name) => ({ name, ok: false, error: error?.message || 'Voice state operation failed' }));
      operation.result = { results, summary: summary(results) };
    } finally {
      operation.pending = false;
      operation.completedAt = Date.now();
      emitLive('operation.completed', { operation: 'state', operationId, ...operation.result });
      const expiry = setTimeout(() => voiceStateOperations.delete(operationId), 10 * 60 * 1000);
      expiry.unref?.();
    }
  });
  return res.status(202).json({ success: true, pending: true, operationId });
});
app.get('/api/voice/state/operations/:operationId', (req, res) => {
  const operation = voiceStateOperations.get(String(req.params.operationId || ''));
  if (!operation) return fail(res, new Error('Voice state operation not found or expired'), 404);
  return ok(res, { operationId: operation.id, pending: operation.pending, result: operation.result });
});
app.post('/api/voice/join-all', async (req, res) => {
  const { guildId, channelId, selfMute, selfDeaf } = req.body || {};
  const accounts = [...clients.keys()];
  if (!guildId || !channelId) return fail(res, new Error('guildId and channelId are required'), 400);
  const release = await acquireAutomationCommandLocks(accounts);
  try {
    const conflict = timedRoomConflict(accounts, guildId, channelId, true);
    if (conflict) return fail(res, new Error(conflict), 409);
    const results = await mapWithConcurrency(accounts, 8, (name) => joinRoomByHand(name, guildId, channelId, { selfMute, selfDeaf }));
    emitLive('operation.completed', { operation: 'join-all', results, summary: summary(results) });
    return ok(res, { results, summary: summary(results) });
  } finally { release(); }
});
app.post('/api/voice/distribute-random', async (req, res) => {
  const requested = cleanAccounts(req.body?.accounts);
  const accounts = requested.length ? requested : [...clients.keys()];
  const guildId = String(req.body?.guildId || '').trim();
  const channelIds = cleanChannelIds(req.body?.channelIds);
  if (!guildId || !channelIds.length) return fail(res, new Error('guildId and channelIds are required'), 400);
  const release = await acquireAutomationCommandLocks(accounts);
  try {
    const conflict = timedRoomConflict(accounts, guildId);
    if (conflict) return fail(res, new Error(conflict), 409);
    const rooms = spreadOverRooms(accounts, guildId, channelIds);
    const results = await mapWithConcurrency(accounts, 8, async (name) => {
      const { channelId, error } = rooms.get(name);
      return channelId ? joinRoomByHand(name, guildId, channelId) : { name, ok: false, error };
    });
    emitLive('operation.completed', { operation: 'distribute-random', results, summary: summary(results) });
    return ok(res, { results, summary: summary(results) });
  } finally { release(); }
});

// `time` from the dashboard, with the rules and locks of the Discord command. An
// account that was left out, or could not return, has a result that says why.
app.post('/api/voice/time/start', async (req, res) => {
  const guildId = String(req.body?.guildId || '').trim();
  const channelId = String(req.body?.channelId || '').trim();
  const durationMs = Number(req.body?.durationMs);
  if (!guildId || !channelId) return fail(res, new Error('guildId and channelId are required'), 400);
  const durationError = timedRoomDurationError(durationMs);
  if (durationError) return fail(res, new Error(durationError), 400);
  const release = await acquireTimedRoomLocks();
  try {
    const { accounts = [], skipped = [], ...result } = await startTimedRoom(guildId, channelId, durationMs);
    const leftOut = skipped.map(({ name, error }) => ({ name, ok: false, error }));
    if (!result.ok) return fail(res, new Error(result.error), 409, { results: leftOut });
    return ok(res, { endsAt: result.endsAt, results: [...accounts.map((name) => ({ name, ok: true, channelId })), ...leftOut] });
  } finally { release(); }
});
app.post('/api/voice/time/extend', async (req, res) => {
  const durationMs = Number(req.body?.durationMs);
  const durationError = timedRoomDurationError(durationMs);
  if (durationError) return fail(res, new Error(durationError), 400);
  // One that is still gathering the accounts sets its end when all of them are there.
  const release = await acquireAutomationCommandLock(TIMED_ROOM_LIFECYCLE_LOCK);
  try {
    const result = extendTimedRoom(durationMs);
    return result.ok ? ok(res, { endsAt: result.endsAt }) : fail(res, new Error(result.error), 409);
  } finally { release(); }
});
app.post('/api/voice/time/stop', async (_req, res) => {
  const release = await acquireTimedRoomLocks();
  try {
    const accounts = [...(timedRoomOverride?.accounts || [])];
    const { skipped = [], ...result } = await finishTimedRoomOverride('dashboard');
    if (!result.ok) return fail(res, new Error(result.error), 409);
    const failures = new Map(skipped.map(({ name, error }) => [name, { name, ok: false, error }]));
    return ok(res, { results: accounts.map((name) => failures.get(name) || { name, ok: true }) });
  } finally { release(); }
});

// An account has one voice room, so a rotation in one server and a state cycle in
// another can never both work.
function otherServerTaskConflict(accounts, guildId, type) {
  const others = type === 'rotation' ? stateCycles : rotations;
  const names = accounts.filter((name) => [...others.values()].some((task) => task.active !== false
    && (task.accounts || []).includes(name) && String(task.guildId) !== String(guildId)));
  if (!names.length) return null;
  return `الحسابات ${names.join(', ')} عليها ${type === 'rotation' ? 'تدوير حالات' : 'تدوير رومات'} في سيرفر آخر؛ أوقفه أولًا`;
}
app.post('/api/voice/rotation/start', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  const channels = cleanChannelIds(req.body?.channelIds);
  const guildId = String(req.body?.guildId || '').trim();
  if (!accounts.length || !guildId || channels.length < 2) return fail(res, new Error('At least two channels and one account are required'), 400);
  const releaseCommandLocks = await acquireAutomationCommandLocks(accounts);
  try {
    const conflict = timedRoomConflict(accounts, guildId) || otherServerTaskConflict(accounts, guildId, 'rotation');
    if (conflict) return fail(res, new Error(conflict), 409);
    const targetFailures = validateRotationTargetsForAccounts(accounts, guildId, channels);
    if (targetFailures.length) {
      const details = targetFailures.map((item) => `${item.name}${item.channelId ? ` (${item.channelId})` : ''}: ${item.error}`).join(' | ');
      return fail(res, new Error(`Rotation was not started because selected accounts cannot access every target: ${details}`), 400, { results: targetFailures });
    }
    // A replacement takes over only these accounts; peers in their existing task
    // stay enrolled. The new task is registered before any voice work starts, so
    // two starts can never overlap.
    for (const name of accounts) removeAccountFromAutomationTasks(name, ['rotation']);
    const task = createRotationTask({
      accounts, guildId, guildName: req.body?.guildName, channels,
      intervalMs: taskIntervalMs(req.body?.intervalMs, 60_000), randomOrder: req.body?.randomOrder === true,
    });
    attachRotationRunner(task);
    rotations.set(task.id, task);
    persistAutomationTasks();
    emitLive('task.started', { id: task.id, taskType: 'rotation', initializing: true, accounts: task.accounts });
    // Entering a room can take seconds per account; the browser gets its answer
    // now and follows the progress through live events.
    runRotationStep(task, [...task.accounts], { event: 'task.initialized', byHand: true })
      .catch((error) => logMediaEvent('error', 'automation.rotation_initialization_failed', { id: task.id, guildId, error: error?.message || String(error) }));
    return ok(res, { id: task.id, started: true, initializing: true, accounts: task.accounts, summary: { total: accounts.length, ok: 0, failed: 0, skipped: 0, pending: accounts.length, retries: 0 } });
  } finally { releaseCommandLocks(); }
});
app.post('/api/voice/rotation/stop', (req, res) => {
  if (!stopAutomationTask('rotation', req.body?.id)) return fail(res, new Error('Rotation not found'), 404);
  return ok(res);
});
function findAutomationTask(type, id) {
  const collection = type === 'rotation' ? rotations : stateCycles;
  return collection.get(String(id || '')) || null;
}
function taskHasAccountElsewhere(name, guildId, type, currentId) {
  const collection = type === 'rotation' ? rotations : stateCycles;
  for (const [id, task] of collection) {
    if (String(id) === String(currentId)) continue;
    if ((task.accounts || []).includes(name)) return true;
  }
  return false;
}
function automationAccountCheck(name, task, type) {
  const entry = clients.get(name);
  if (!entry?.client) return { name, available: false, reason: 'الحساب غير متصل' };
  const guild = entry.client.guilds?.cache?.get?.(task.guildId);
  if (!guild) return { name, available: false, reason: 'الحساب ليس عضوًا في السيرفر' };
  if (type === 'cycle') {
    const session = voiceSessions.get(sessionKey(name, task.guildId));
    if (!session?.channelId) return { name, available: false, reason: 'الحساب ليس داخل روم صوتي في هذا السيرفر' };
    return { name, available: true, current: session.channelId };
  }
  for (const channelId of task.channels || []) {
    const channel = guild.channels?.cache?.get?.(channelId);
    const me = guild.members?.me || entry.client.user?.id;
    if (!channel || !isVoiceChannel(channel)) return { name, available: false, reason: 'أحد رومات التدوير غير موجود للحساب' };
    if (!canJoin(channel, me)) return { name, available: false, reason: `لا يملك صلاحية دخول روم ${channel.name || channelId}` };
  }
  return { name, available: true };
}
app.get('/api/voice/task/candidates', (req, res) => {
  const type = String(req.query?.type || '');
  const id = String(req.query?.id || '');
  if (!['rotation', 'cycle'].includes(type) || !id) return fail(res, new Error('type and id are required'), 400);
  const task = findAutomationTask(type, id);
  if (!task) return fail(res, new Error('Task not found'), 404);
  const candidates = [...clients.keys()].filter((name) => !(task.accounts || []).includes(name)).map((name) => {
    const check = automationAccountCheck(name, task, type);
    if (check.available && taskHasAccountElsewhere(name, task.guildId, type, task.id)) return { name, available: false, reason: 'الحساب موجود في جلسة تدوير أخرى' };
    const conflict = check.available ? otherServerTaskConflict([name], task.guildId, type) : null;
    return conflict ? { name, available: false, reason: conflict } : check;
  });
  return ok(res, { type, id, candidates });
});
app.post('/api/voice/task/add-accounts', async (req, res) => {
  const type = String(req.body?.type || '');
  const id = String(req.body?.id || '');
  const accounts = cleanAccounts(req.body?.accounts);
  if (!['rotation', 'cycle'].includes(type) || !id || !accounts.length) return fail(res, new Error('type, id and accounts are required'), 400);
  const task = findAutomationTask(type, id);
  if (!task) return fail(res, new Error('Task not found'), 404);
  if (!task.active) return fail(res, new Error('Task is not active'), 409);
  if (task.addingAccounts || !await waitForRotationIdle(task, 10_000)) return fail(res, new Error('Task is changing accounts or voice state; try adding accounts again after the current operation finishes'), 409);
  const checks = accounts.map((name) => {
    if ((task.accounts || []).includes(name)) return { name, available: false, reason: 'الحساب موجود أصلًا في الجلسة' };
    if (taskHasAccountElsewhere(name, task.guildId, type, task.id)) return { name, available: false, reason: 'الحساب موجود في جلسة تدوير أخرى' };
    const conflict = otherServerTaskConflict([name], task.guildId, type);
    return conflict ? { name, available: false, reason: conflict } : automationAccountCheck(name, task, type);
  });
  const rejected = checks.filter((item) => !item.available);
  if (rejected.length) return fail(res, new Error(rejected.map((item) => `${item.name}: ${item.reason}`).join(' | ')), 409, { rejected });
  const added = [];
  task.addingAccounts = true;
  try {
    for (const name of accounts) {
      const releaseCommandLock = await acquireAutomationCommandLock(name);
      try {
        if (!task.active || findAutomationTask(type, id) !== task) return fail(res, new Error('Task stopped before the account could be added'), 409, { added });
        const timedConflict = timedRoomConflict([name], task.guildId);
        if (timedConflict) return fail(res, new Error(timedConflict), 409, { added });
        if ((task.accounts || []).includes(name) || taskHasAccountElsewhere(name, task.guildId, type, task.id)) {
          return fail(res, new Error(`${name}: account is already enrolled in an automation task`), 409, { added });
        }
        const currentCheck = automationAccountCheck(name, task, type);
        if (!currentCheck.available) return fail(res, new Error(`${name}: ${currentCheck.reason}`), 409, { added, rejected: [currentCheck] });

        // Reserve membership before network work so off/on/rot observes the
        // enrollment after this command lock is released, never in a blind gap.
        task.accounts.push(name);
        task.accountPauseState ||= {};
        task.accountPauseState[name] = false;
        const result = type === 'rotation'
          ? await moveRotationAccount(name, task, rotationPreferredChannel(name, task, task.accounts.length - 1), { byHand: true })
          : await advanceStateCycleAccount(task, name, task.runToken, { byHand: true });
        if (!result.ok) {
          forgetTaskAccount(task, name);
          return fail(res, new Error(`${name}: ${result.error || 'تعذر تشغيل الحساب'}`), 409, { added, failed: { name, ...result } });
        }
        if (type === 'rotation') {
          task.accountNextAt ||= {};
          task.accountNextAt[name] = Date.now() + task.intervalMs;
        }
        added.push(name);
        recordTaskResult(task, result);
      } finally {
        releaseCommandLock();
      }
    }
    return ok(res, { id: task.id, type, added, accounts: task.accounts, message: `تمت إضافة ${added.length} حساب`, summary: { total: added.length, ok: added.length, failed: 0, skipped: 0, retries: 0 } });
  } finally {
    task.addingAccounts = false;
    if (task.active && type === 'rotation') task.scheduleNext?.();
    if (added.length) {
      persistAutomationTasks();
      emitLive('task.accounts.added', { id: task.id, taskType: type, accounts: added });
    }
  }
});
function requestedTask(req) {
  const type = String(req.body?.type || '');
  return ['rotation', 'cycle'].includes(type) ? findAutomationTask(type, req.body?.id) : null;
}
const taskIsGone = (task) => findAutomationTask(task.type, task.id) !== task;
// Every value is optional, and what is missing stays as it is. The next step is
// the first one with the new values; no account moves or changes its state now.
app.post('/api/voice/task/update', async (req, res) => {
  const { intervalMs, randomOrder, states, channelIds } = req.body || {};
  const task = requestedTask(req);
  if (!task) return fail(res, new Error('Task not found'), 404);
  const isRotation = task.type === 'rotation';
  const channels = isRotation && channelIds !== undefined ? cleanChannelIds(channelIds) : null;
  if (channels) {
    if (channels.length < 2) return fail(res, new Error('At least two channels are required'), 400);
    // A room that the task has already may stay, even if an account cannot enter it right now.
    const added = channels.filter((channelId) => !task.channels.includes(channelId));
    const connected = task.accounts.filter((name) => getClient(name));
    if (added.length && !connected.length) return fail(res, new Error('New rooms can only be added while an account of the task is connected'), 409);
    const failures = validateRotationTargetsForAccounts(connected, task.guildId, added);
    if (failures.length) {
      const details = failures.map((item) => `${item.name} (${item.channelId}): ${item.error}`).join(' | ');
      return fail(res, new Error(`The task was not changed because some accounts cannot enter the new rooms: ${details}`), 400, { results: failures });
    }
  }
  if (!isRotation && states !== undefined) {
    if (!Array.isArray(states) || states.length < 2 || !validCycleStates(states)) return fail(res, new Error('State cycle contains an invalid voice state'), 400);
    // A step that is under way still uses the old list.
    const isIdle = await waitForRotationIdle(task, 10_000);
    if (taskIsGone(task)) return fail(res, new Error('Task not found'), 404);
    if (!isIdle || task.addingAccounts) return fail(res, new Error('Task is changing accounts or voice state; try again after the current operation finishes'), 409);
    changeCycleStates(task, states);
  }
  if (channels) task.channels = channels;
  if (typeof randomOrder === 'boolean') task.randomOrder = randomOrder;
  if (intervalMs !== undefined) changeTaskInterval(task, taskIntervalMs(intervalMs, task.intervalMs));
  task.scheduleNext?.();
  persistAutomationTasks();
  emitLive('task.updated', { id: task.id, taskType: task.type, nextAt: task.nextAt });
  return ok(res, { id: task.id, nextAt: task.nextAt });
});
// Unlike `off`, the accounts stay in their rooms with their voice state. Without
// names the request is for the whole task.
app.post('/api/voice/task/pause', async (req, res) => {
  const { paused } = req.body || {};
  if (typeof paused !== 'boolean') return fail(res, new Error('paused must be boolean'), 400);
  const task = requestedTask(req);
  if (!task) return fail(res, new Error('Task not found'), 404);
  const named = cleanAccounts(req.body?.accounts);
  const accounts = task.accounts.filter((name) => !named.length || named.includes(name));
  const release = await acquireAutomationCommandLocks(accounts);
  try {
    if (taskIsGone(task)) return fail(res, new Error('Task not found'), 404);
    const conflict = timedRoomConflict(accounts, task.guildId);
    if (conflict) return fail(res, new Error(conflict), 409);
    const results = paused
      ? accounts.filter((name) => !rotationAccountPaused(task, name)).map((name) => ({ name, ...setRotationAccountPaused(task, name, true) }))
      : await continueTaskAccounts(task, accounts);
    return ok(res, { results, summary: summary(results) });
  } finally { release(); }
});
// The accounts stay in their rooms. A task without accounts ends.
app.post('/api/voice/task/remove-accounts', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  const task = requestedTask(req);
  if (!task) return fail(res, new Error('Task not found'), 404);
  if (!accounts.length) return fail(res, new Error('accounts are required'), 400);
  const release = await acquireAutomationCommandLocks(accounts);
  try {
    if (taskIsGone(task)) return fail(res, new Error('Task not found'), 404);
    const conflict = timedRoomConflict(accounts, task.guildId);
    if (conflict) return fail(res, new Error(conflict), 409);
    const removed = accounts.filter((name) => removeAccountFromAutomationTasks(name, [task.type], [task.id]));
    return ok(res, { removed, stopped: taskIsGone(task) });
  } finally { release(); }
});
function validCycleStates(states) {
  return states.every((item) => item && typeof item === 'object'
    && ['selfMute', 'selfDeaf', 'selfVideo', 'selfStream'].every((key) => item[key] === undefined || typeof item[key] === 'boolean')
    && !(item.selfDeaf === true && (item.selfVideo === true || item.selfStream === true)));
}
app.post('/api/voice/state-cycle/start', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  const guildId = String(req.body?.guildId || '').trim();
  const { states } = req.body || {};
  if (!accounts.length || !guildId || !Array.isArray(states) || states.length < 2) return fail(res, new Error('At least two states and one account are required'), 400);
  if (!validCycleStates(states)) return fail(res, new Error('State cycle contains an invalid voice state'), 400);
  const releaseCommandLocks = await acquireAutomationCommandLocks(accounts);
  try {
    const conflict = timedRoomConflict(accounts, guildId) || otherServerTaskConflict(accounts, guildId, 'cycle');
    if (conflict) return fail(res, new Error(conflict), 409);
    // Same-kind replacement, as for rotations and `rot`. The previous cycle stays
    // until the new request is known to be valid.
    for (const name of accounts) removeAccountFromAutomationTasks(name, ['cycle']);
    const task = createStateCycleTask({ accounts, guildId, guildName: req.body?.guildName, states, randomOrder: req.body?.randomOrder, intervalMs: taskIntervalMs(req.body?.intervalMs, 300_000) });
    attachStateCycleRunner(task);
    stateCycles.set(task.id, task);
    persistAutomationTasks();
    emitLive('task.started', { id: task.id, taskType: 'cycle', initializing: true, accounts: task.accounts });
    // Camera and Go Live start one after another through the media queue, which
    // can take minutes for many accounts; the request does not wait for that.
    runStateCycleStep(task, { event: 'task.initialized', byHand: true })
      .catch((error) => logMediaEvent('error', 'state_cycle.initialization_failed', { taskId: task.id, error: error?.message || String(error) }));
    return ok(res, { id: task.id, started: true, initializing: true, summary: { total: accounts.length, ok: 0, failed: 0, pending: accounts.length } });
  } finally { releaseCommandLocks(); }
});
app.post('/api/voice/state-cycle/stop', (req, res) => {
  if (!stopAutomationTask('cycle', req.body?.id)) return fail(res, new Error('State cycle not found'), 404);
  return ok(res);
});

async function restoreSavedAccounts() {
  const saved = loadAccounts();
  savedAccountRecords = new Map(saved.map((item) => [item.name, item]));
  failedAccountRecords.clear();
  if (!saved.length) {
    persistAccountSnapshots();
    return;
  }
  const restored = saved;
  console.log(`[accounts] restoring all ${restored.length} saved account${restored.length === 1 ? '' : 's'} with concurrency=${ACCOUNT_RESTORE_CONCURRENCY}`);
  await mapWithConcurrency(restored, ACCOUNT_RESTORE_CONCURRENCY, async (account) => {
    if (!isSavedToken(account.token)) return; // It was removed while the others connected.
    try { await connectOneWithRetry(account.token, account.name); }
    catch (error) { console.warn(`[accounts] unable to restore ${account.name}:`, redact(error.message)); }
  });
  persistAccountSnapshots();
}
async function restoreAutomationTasks(saved = loadAutomationTasks()) {
  const isTimedPause = (taskId, account) => (saved.timedRoomOverride?.tasks || []).some((item) =>
    String(item.taskId) === String(taskId) && String(item.account) === String(account) && item.wasPaused !== true);
  const restoreTask = (item, type, details) => {
    const accounts = cleanAccounts(item.accounts).filter((name) => !taskAccountConflicts([name], item.guildId, type).length);
    if (!accounts.length) return null;
    const accountPauseState = Object.fromEntries(accounts.map((name) => [name, persistedAccountPaused(item, name) || isTimedPause(item.id, name)]));
    return {
      ...item, type, accounts, accountPauseState, pausedAccounts: accounts.filter((name) => accountPauseState[name]),
      runToken: Number(item.runToken || 0), initializing: false, running: false, addingAccounts: false, active: true, ...details(accounts),
    };
  };
  for (const item of Array.isArray(saved.rotations) ? saved.rotations : []) {
    if (!item?.id || !item.guildId || !Array.isArray(item.channels) || item.channels.length < 2) continue;
    const intervalMs = taskIntervalMs(item.intervalMs, 60_000);
    const task = restoreTask(item, 'rotation', (accounts) => {
      const fallbackDeadline = Number(item.nextAt) || Date.now() + intervalMs;
      return {
        intervalMs, nextAt: fallbackDeadline, accountTargets: { ...(item.accountTargets || {}) }, pausedRemainingMs: { ...(item.pausedRemainingMs || {}) },
        accountNextAt: Object.fromEntries(accounts.map((name) => [name, Number(item.accountNextAt?.[name]) || fallbackDeadline])),
      };
    });
    if (!task) continue;
    attachRotationRunner(task);
    rotations.set(task.id, task);
    scheduleRotationTask(task);
  }
  for (const item of Array.isArray(saved.stateCycles) ? saved.stateCycles : []) {
    if (!item?.id || !item.guildId || !Array.isArray(item.states) || item.states.length < 2) continue;
    const task = restoreTask(item, 'cycle', (accounts) => {
      const intervalMs = taskIntervalMs(item.intervalMs, 300_000);
      const firstAccount = accounts[0];
      const firstHistory = item.stateHistory?.[firstAccount];
      const isStateIndex = (value) => Number.isInteger(value) && value >= 0 && value < item.states.length;
      const legacyIndex = Number(item.accountStateIdx?.[firstAccount] ?? (Array.isArray(firstHistory) ? firstHistory.at(-1) : NaN));
      return {
        intervalMs, nextAt: Number(item.nextAt) || Date.now() + intervalMs, accountStateIdx: { ...(item.accountStateIdx || {}) }, stateHistory: { ...(item.stateHistory || {}) },
        // Tasks saved before there was a choice changed their states at random.
        randomOrder: item.randomOrder !== false,
        currentStateIdx: isStateIndex(Number(item.currentStateIdx ?? NaN)) ? Number(item.currentStateIdx) : isStateIndex(legacyIndex) ? legacyIndex : 0,
      };
    });
    if (!task) continue;
    attachStateCycleRunner(task);
    stateCycles.set(task.id, task);
    // A restart ends the live camera or stream, but the task and its last state
    // are saved. Re-join the saved room, apply that same state again and give it
    // a full interval instead of jumping to another state at once.
    runStateCycleStep(task, {
      event: 'task.restored',
      worker: (cycle, name, runToken) => withResultRetry(() => restoreStateCycleAccount(name, cycle, runToken)),
    }).catch((error) => logMediaEvent('error', 'state_cycle.restore_failed', { taskId: task.id, error: error?.message || String(error) }));
  }
}
/**
 * What the copies next to a data file hold is loaded with it at the start. Once
 * the file itself has all of it they go into a folder; otherwise they would bring
 * back at every start what was removed since.
 */
function setMergedCopiesAside() {
  const savers = { 'accounts.enc': persistConnectedAccounts, 'voice-sessions.json': persistSessions, 'automation-tasks.json': persistAutomationTasks, 'playing-sessions.json': persistPlayingSessions, 'profile-texts.json': () => persistProfileTexts() };
  const folder = path.join(DATA_DIR, `.merged-copies-${Date.now()}`);
  for (const [name, save] of Object.entries(savers)) {
    const copies = listDataFiles(name).filter((file) => file.name !== name);
    if (!copies.length || !save()) continue;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const copy of copies) fs.renameSync(copy.fullPath, path.join(folder, copy.name));
    console.log(`[storage] merged ${copies.map((copy) => copy.name).join(', ')} into ${name}; kept in ${path.basename(folder)}`);
  }
}
/** The next change of a task writes the file without what could not be restored, so it is copied before that. */
function keepTasksOfFailedRestore() {
  const copy = path.join(DATA_DIR, `.automation-tasks.failed-restore-${Date.now()}.json`);
  try {
    if (!fs.existsSync(AUTOMATION_TASKS_FILE)) return;
    fs.copyFileSync(AUTOMATION_TASKS_FILE, copy);
    fs.chmodSync(copy, 0o600);
    console.warn(`[restore] not every saved task could be restored; the file before that is kept in ${path.basename(copy)}`);
  } catch (error) { console.warn('[restore] unable to keep the saved tasks:', error.message); }
}
async function restoreStartupState() {
  await withAutomationTaskPersistenceSuppressed(async () => {
    const savedTasks = loadAutomationTasks();
    tasksToRestore = savedTasks;
    // One broken part must not cost the user the others. The error is still
    // raised at the end, so an incomplete restore does not write the file itself.
    const failures = [];
    const restore = async (part, run) => {
      try { await run(); }
      catch (error) { failures.push(`${part}: ${error?.message || error}`); }
    };
    await restore('queued voice leaves', () => restorePendingVoiceLeaves(savedTasks.pendingVoiceLeaves));
    await restore('rooms before off', () => restoreRoomsBeforeOff(savedTasks.roomsBeforeOff));
    await restore('accounts', () => restoreSavedAccounts());
    await restore('automation tasks', () => restoreAutomationTasks(savedTasks));
    await restore('timed room', () => restoreTimedRoomOverride(savedTasks.timedRoomOverride));
    tasksToRestore = null;
    if (!failures.length) return;
    keepTasksOfFailedRestore();
    throw new Error(failures.join(' | '));
  });
  setMergedCopiesAside();
}

// ============================================================================
// Profile Section: Shared Guild Tags & Nitro Check
// ============================================================================
const PROFILE_NITRO_CACHE_TTL_MS = 10 * 60 * 1000;
const PROFILE_GUILD_TAG_CACHE_TTL_MS = 5 * 60 * 1000;

const profileNitroCache = new Map();
const profileGuildTagCache = new Map();

function getAccountTokenEntry(accountName) {
  const key = findCaseInsensitiveKey(clients, accountName);
  return key ? { name: key, entry: clients.get(key) } : null;
}

// options.rateLimitBudgetMs: how long to wait in total when Discord answers 429.
async function discordUserRest(accountName, endpoint, options = {}) {
  let budgetMs = Math.max(0, Number(options.rateLimitBudgetMs) || 0);
  for (;;) {
    try { return await discordUserRestOnce(accountName, endpoint, options); }
    catch (error) {
      // Never earlier than Discord asked for; without a budget the caller decides.
      const waitMs = error?.status === 429 ? Math.max(500, discordRetryAfterMs(error)) : 0;
      if (!waitMs || waitMs > budgetMs) throw error;
      budgetMs -= waitMs;
      options.onRateLimit?.(waitMs);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
async function discordUserRestOnce(accountName, endpoint, options = {}) {
  const boundName = options.identity ? currentIdentityName(options.identity) : accountName;
  if (!boundName) throw identityChangedError(accountName);
  const found = getAccountTokenEntry(boundName);
  if (!found || !found.entry?.token) {
    throw new Error(`Account is not connected: ${accountName}`);
  }
  if (requestsArePaused(found.entry)) throw requestsPausedError();
  const method = String(options.method || 'GET').toUpperCase();
  const clientHeaders = Object.fromEntries(
    Object.entries(found.entry?.client?.options?.http?.headers || {}).filter(([, value]) => value !== undefined)
  );
  const headers = {
    ...clientHeaders,
    Referer: 'https://discord.com/channels/@me',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    ...(method !== 'GET' && method !== 'HEAD' ? { Origin: 'https://discord.com' } : {}),
    Authorization: found.entry.token,
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  };
  const timeoutMs = Math.max(5000, Number(options.timeoutMs || 15_000));
  const response = await fetch(`https://discord.com/api/v9${endpoint}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.ok) found.entry.requestAccepted?.();
  if (response.status === 204) return null;
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
  if (!response.ok) {
    if (response.status === 401) found.entry.checkToken?.(`${method} ${endpoint.split('?')[0]}`);
    // A CAPTCHA and some refusals come without a message; then show what did come.
    const details = data ? `: ${JSON.stringify(data).slice(0, 300)}` : '';
    const err = new Error(extractCaptchaPayload({ rawError: data })
      ? 'Discord wants the owner of the account to confirm this (CAPTCHA)'
      : data?.message || `Discord HTTP ${response.status}${details}`);
    err.status = response.status;
    err.code = data?.code;
    err.rawError = data;
    if (response.status === 429) err.headers = response.headers;
    throw err;
  }
  return data;
}

function describeNitroTier(premiumType) {
  const code = Number(premiumType) || 0;
  if (code === 2) return { premiumType: 2, tier: 'nitro', label: 'Nitro' };
  if (code === 1) return { premiumType: 1, tier: 'classic', label: 'Nitro Classic' };
  if (code === 3) return { premiumType: 3, tier: 'basic', label: 'Nitro Basic' };
  return { premiumType: 0, tier: 'none', label: 'بدون نيترو' };
}

function guildTagBadgeUrl(guildId, badgeHash) {
  return badgeHash ? `https://cdn.discordapp.com/guild-tag-badges/${guildId}/${badgeHash}.png?size=32` : null;
}
function formatPrimaryGuild(pg) {
  if (!pg || typeof pg !== 'object' || !pg.identity_guild_id) return null;
  const guildId = String(pg.identity_guild_id);
  const badge = typeof pg.badge === 'string' && pg.badge ? pg.badge : null;
  // identity_enabled is null when Discord itself cleared the tag, for example
  // because the server no longer offers one.
  return { guildId, enabled: pg.identity_enabled === true, tag: pg.tag || null, badge, badgeUrl: guildTagBadgeUrl(guildId, badge) };
}

async function checkAccountNitro(accountName, { force = false } = {}) {
  const found = getAccountTokenEntry(accountName);
  if (!found) {
    return { ok: false, name: accountName, premiumType: 0, tier: 'unknown', label: 'غير متصل', error: 'Account is not connected' };
  }
  const cacheKey = found.name.toLocaleLowerCase();
  const cached = profileNitroCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.checkedAt < PROFILE_NITRO_CACHE_TTL_MS) {
    return { ok: true, name: found.name, ...cached };
  }
  try {
    const identity = captureAccountIdentity(found.name);
    const me = await discordUserRest(found.name, '/users/@me', { identity });
    if (!currentIdentityName(identity)) throw identityChangedError(found.name);
    const info = describeNitroTier(me?.premium_type);
    const primaryGuild = formatPrimaryGuild(me?.primary_guild || me?.clan);
    const record = {
      ...info,
      userId: me?.id || found.entry?.client?.user?.id || null,
      username: me?.username || found.entry?.client?.user?.username || found.name,
      globalName: me?.global_name || found.entry?.client?.user?.globalName || me?.username || found.name,
      primaryGuild,
      checkedAt: Date.now(),
    };
    profileNitroCache.set(cacheKey, record);
    return { ok: true, name: found.name, ...record };
  } catch (error) {
    return {
      ok: false,
      name: found.name,
      premiumType: 0,
      tier: 'unknown',
      label: 'فشل الفحص',
      error: discordErrorDetails(error, 'Failed to check account Nitro status'),
    };
  }
}

// The server's tag, or null when it certainly has none. Throws when Discord did
// not answer: a failed lookup is neither "no tag" nor a reason to guess one, and
// only certain answers are remembered.
async function resolveGuildTagInfo(accountName, guild) {
  const guildId = String(guild?.id || '').trim();
  if (!guildId) return null;
  const cached = profileGuildTagCache.get(guildId);
  if (cached && Date.now() - cached.checkedAt < PROFILE_GUILD_TAG_CACHE_TTL_MS) return cached.info;
  const known = guild?.profile?.tag ? guild.profile : guild?.clan;
  let tag = known?.tag || null;
  // As a string this is the image hash; Discord also uses "badge" for a number.
  let badge = [known?.badge_hash, known?.badge].find((value) => typeof value === 'string' && value) || null;
  let source = guild;
  // A join result can be a partial server without any feature list: ask Discord.
  if (!tag && (!Array.isArray(guild?.features) || guild.features.includes('GUILD_TAGS'))) {
    const profile = await discordUserRest(accountName, `/guilds/${guildId}/profile`, { timeoutMs: 8000, rateLimitBudgetMs: 10_000 });
    tag = profile?.tag || null;
    badge = profile?.badge_hash || null;
    source = { name: guild?.name || profile?.name, icon: guild?.icon || profile?.icon_hash };
  }
  const info = tag ? {
    guildId,
    guildName: String(source?.name || guildId),
    guildIcon: source?.icon ? `https://cdn.discordapp.com/icons/${guildId}/${source.icon}.png?size=64` : null,
    tag,
    badge,
    badgeUrl: guildTagBadgeUrl(guildId, badge),
  } : null;
  profileGuildTagCache.set(guildId, { checkedAt: Date.now(), info });
  return info;
}

app.get('/api/profile/status', (_req, res) => {
  const nitro = {};
  for (const [key, val] of profileNitroCache.entries()) {
    nitro[key] = val;
  }
  const limits = Object.fromEntries(Object.entries(PROFILE_TEXTS).map(([field, { limit }]) => [field, limit]));
  return ok(res, { nitro, texts: { limits, lists: profileTextLists, shortest: PROFILE_ROTATION_MIN_MS, rotations: publicProfileRotations(), run: profileRun, results: profileRunResults } });
});

app.post('/api/profile/nitro/check', async (req, res) => {
  const requested = cleanAccounts(req.body?.accounts);
  const accounts = requested.length ? requested : [...clients.keys()];
  const force = req.body?.force !== false;
  if (!accounts.length) return ok(res, { results: [], summary: { total: 0, nitro: 0, noNitro: 0, failed: 0 } });
  const results = await mapWithConcurrency(accounts, 3, async (name) => checkAccountNitro(name, { force }));
  const summary = {
    total: results.length,
    nitro: results.filter((r) => r.ok && r.premiumType > 0).length,
    noNitro: results.filter((r) => r.ok && !r.premiumType).length,
    failed: results.filter((r) => !r.ok).length,
  };
  return ok(res, { results, summary });
});

app.post('/api/profile/tags/shared', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  if (!accounts.length) return fail(res, new Error('حدد حساباً واحداً على الأقل'), 400);
  const connected = accounts.filter((name) => Boolean(getAccountTokenEntry(name)));
  if (!connected.length) return fail(res, new Error('لا توجد حسابات متصلة من المحددة'), 404);

  const accountSummaries = await mapWithConcurrency(connected, 4, async (name) => {
    try {
      const [meInfo, guilds] = await Promise.all([
        checkAccountNitro(name, { force: true }),
        discordUserRest(name, '/users/@me/guilds', { timeoutMs: 12_000, rateLimitBudgetMs: 10_000 }).catch((error) => {
          const cached = [...(getClient(name)?.guilds?.cache?.values?.() || [])];
          if (!cached.length) throw error;
          return cached.map((guild) => ({ id: guild.id, name: guild.name, icon: guild.icon, features: guild.features || [] }));
        }),
      ]);
      const guildsById = new Map((Array.isArray(guilds) ? guilds : []).filter((guild) => guild?.id).map((guild) => [String(guild.id), guild]));
      return {
        name,
        guildsById,
        guildCount: guildsById.size,
        // Without an answer about the account, say nothing about its current tag.
        ...(meInfo.ok ? { primaryGuild: meInfo.primaryGuild || null, nitroLabel: meInfo.label, premiumType: meInfo.premiumType || 0 } : { error: meInfo.error }),
      };
    } catch (error) {
      return { name, guildCount: 0, error: discordErrorDetails(error, 'Failed to read guilds') };
    }
  });

  // One entry per server, with the selected accounts that are members of it.
  const readable = accountSummaries.filter((item) => item.guildsById);
  const guildMembers = new Map();
  for (const { name, guildsById } of readable) {
    for (const [guildId, guild] of guildsById) {
      if (!guildMembers.has(guildId)) guildMembers.set(guildId, { guild, members: [] });
      guildMembers.get(guildId).members.push(name);
    }
  }
  const candidates = [...guildMembers.values()].filter(({ guild }) => !Array.isArray(guild.features) || guild.features.includes('GUILD_TAGS'));
  const unresolved = [];
  const found = await mapWithConcurrency(candidates, 4, async ({ guild, members }, index) => {
    // Spread the lookups over the members, so no single account hits the limit.
    try {
      const info = await resolveGuildTagInfo(members[index % members.length], guild);
      return info && { ...info, members, count: members.length, total: connected.length };
    } catch (error) {
      unresolved.push({ guildId: String(guild.id), guildName: String(guild.name || guild.id), error: discordErrorDetails(error, 'Failed to read the server tag') });
      return null;
    }
  });
  const tags = found.filter(Boolean).sort((a, b) => b.count - a.count || a.guildName.localeCompare(b.guildName));

  return ok(res, {
    sharedTags: tags.filter((tag) => tag.count === connected.length),
    otherTags: tags.filter((tag) => tag.count < connected.length),
    unresolved,
    sharedGuildCount: [...guildMembers.values()].filter(({ members }) => members.length === connected.length).length,
    accountSummaries: accountSummaries.map(({ guildsById, ...summaryItem }) => summaryItem),
    totalSelected: connected.length,
  });
});

const TAG_RATE_LIMIT_BUDGET_MS = 30_000;
async function setAccountGuildTag(name, guildId, enabled = true, identity = captureAccountIdentity(name)) {
  const base = { account: name, guildId, enabled };
  const progress = (status, details) => emitLive('profile.tag.progress', { ...base, status, ...details, at: Date.now() });
  progress('running', { message: enabled ? 'جاري وضع التاق...' : 'جاري إزالة التاق...' });
  try {
    if (!identity) throw new Error(`Account is not connected: ${name}`);
    const response = await withProfileWriteLock(identity.name, () => discordUserRest(name, '/users/@me/clan', {
      identity,
      method: 'PUT',
      body: { identity_guild_id: enabled ? guildId : null, identity_enabled: Boolean(enabled && guildId) },
      rateLimitBudgetMs: TAG_RATE_LIMIT_BUDGET_MS,
      onRateLimit: (waitMs) => progress('running', { message: `طلب Discord الانتظار ${Math.ceil(waitMs / 1000)} ثانية، ثم نكمل تلقائيًا` }),
    }));
    // Discord answers with the user, including the tag that is shown now. When
    // it does, that decides, not the status code of the request.
    const reported = response?.primary_guild !== undefined ? response.primary_guild : response?.clan;
    const pg = formatPrimaryGuild(reported !== undefined ? reported : (enabled ? { identity_guild_id: guildId, identity_enabled: true } : null));
    const shownGuildId = pg?.enabled ? pg.guildId : null;
    if (shownGuildId !== (enabled ? String(guildId) : null)) {
      throw new Error(enabled ? 'استلم Discord الطلب لكنه لم يفعّل تاق هذا السيرفر على الحساب' : 'استلم Discord الطلب لكن التاق ما زال ظاهرًا');
    }
    const cacheKey = name.toLocaleLowerCase();
    if (profileNitroCache.has(cacheKey) && currentIdentityName(identity)) {
      profileNitroCache.set(cacheKey, { ...profileNitroCache.get(cacheKey), primaryGuild: pg });
    }
    const result = { ok: true, ...base, primaryGuild: pg, message: enabled ? 'تم وضع التاق بنجاح' : 'تمت إزالة التاق' };
    progress('done', result);
    return result;
  } catch (error) {
    const waitMs = error?.status === 429 ? discordRetryAfterMs(error) : 0;
    const errMsg = waitMs ? `Discord يحد من تغيير التاق الآن؛ أعد المحاولة بعد ${Math.ceil(waitMs / 1000)} ثانية`
      : [10004, 50001, 50055].includes(Number(error?.code)) ? `الحساب ليس عضوًا في هذا السيرفر، أو أن السيرفر لا يقدم تاقًا (Discord code ${error.code})`
        : discordErrorDetails(error, 'فشل تغيير التاق');
    const result = { ok: false, ...base, error: errMsg, message: errMsg };
    progress('failed', result);
    return result;
  }
}
// false only when the account's own server list is loaded and lacks the server.
function isGuildMember(name, guildId) {
  const guilds = getClient(name)?.guilds?.cache;
  return !guilds?.size || guilds.has(String(guildId));
}

// Puts on the tag after a confirmed join, if that was asked for. A failure never
// changes the join result.
async function runPostJoinSteps(requestedName, joinResult, requested, identity = captureAccountIdentity(requestedName)) {
  if (requested?.applyTag !== true) return null;
  const name = currentIdentityName(identity);
  let tag;
  if (!name) tag = { status: 'failed', message: identityChangedError(requestedName).message };
  else if (joinResult?.ok !== true || joinResult.verified !== true) tag = { status: 'skipped', message: 'لم تتأكد العضوية بعد' };
  else {
    try {
      const guildId = String(joinResult.guild?.id || '');
      const guild = getClient(name)?.guilds?.cache?.get?.(guildId) || joinResult.guild;
      const info = await resolveGuildTagInfo(name, guild);
      if (!info) tag = { status: 'skipped', message: 'السيرفر ليس له تاق' };
      else {
        const result = await setAccountGuildTag(name, guildId, true, identity);
        tag = { status: result.ok ? 'done' : 'failed', message: result.message };
      }
    } catch (error) {
      tag = { status: 'failed', message: discordErrorDetails(error, 'فشل وضع التاق') };
    }
  }
  const outcome = { tag };
  const join = joinOf(name || requestedName);
  if (join) join.postJoin = outcome;
  emitLive('join.post_steps', { account: name || requestedName, postJoin: outcome });
  return outcome;
}

app.post('/api/profile/tags/apply', async (req, res) => {
  const accounts = cleanAccounts(req.body?.accounts);
  if (!accounts.length) return fail(res, new Error('حدد حساباً واحداً على الأقل'), 400);
  const enabled = req.body?.enabled !== false;
  const guildId = enabled ? String(req.body?.guildId || '').trim() : null;
  if (enabled && !guildId) return fail(res, new Error('guildId مطلوب'), 400);

  const results = [];
  const identities = accounts.map((name) => captureAccountIdentity(name));
  for (let i = 0; i < accounts.length; i += 1) {
    const name = accounts[i];
    if (enabled && !isGuildMember(name, guildId)) {
      const message = 'الحساب ليس عضوًا في هذا السيرفر';
      const result = { ok: false, account: name, guildId, enabled, notMember: true, error: message, message };
      emitLive('profile.tag.progress', { ...result, status: 'failed', at: Date.now() });
      results.push(result);
      continue;
    }
    results.push(await setAccountGuildTag(name, guildId, enabled, identities[i]));
    if (i < accounts.length - 1) {
      await applyHumanStepPause(name, 'profileStep', 550);
    }
  }
  const summary = {
    total: results.length,
    ok: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  };
  return ok(res, { results, summary });
});

// --- Nickname, bio and status ----------------------------------------------
// The three texts of a profile. They work alike, but every request changes only
// one of them, so that a new nickname can never overwrite a bio. `key` is what
// Discord calls it, `value` writes a text the way Discord wants it (an empty one
// removes it), and `read` and `keep` are for what the connection of the account knows. An
// emoji counts as two of `limit` or more, as in the boxes of the page: the login library
// fails at a longer status, also when it comes from Discord, and that would end the server.
// The nickname has no address here: it changes only inside a server, because Discord wants
// a CAPTCHA for the name that all of Discord shows.
const PROFILE_TEXTS = {
  nickname: { limit: 32, value: (text) => text || null, read: (client) => client?.user?.globalName },
  bio: { limit: 190, endpoint: '/users/@me/profile', key: 'bio', value: (text) => text, read: (client) => client?.user?.bio, keep: (client, value) => { client.user.bio = value; } },
  status: {
    limit: 128,
    endpoint: '/users/@me/settings',
    key: 'custom_status',
    value: (text) => (text ? { text, emoji_id: null, emoji_name: null, expires_at: null } : null),
    read: (client) => client?.settings?.customStatus,
    // Others see the status that the connection of the account shows, so it is told as well,
    // as the login library does.
    keep: (client, value) => { client.settings._patch({ custom_status: value }); },
  },
};
// What a server can show instead of the text of all Discord: a nickname, and with Nitro a
// bio. A status is one for all of Discord. `property` is where the member of the account has
// it; the bio is there only after it was set here, because Discord does not send it.
const SERVER_TEXTS = { nickname: { key: 'nick', property: 'nickname' }, bio: { key: 'bio', property: 'bio' } };
const hasServerBio = (client) => describeNitroTier(client?.user?.premiumType).tier === 'nitro';
const ownMember = (client, guildId) => client?.guilds?.cache?.get?.(guildId)?.members?.cache?.get?.(client.user?.id);
/** How a text is read and changed in one server, or without a server in all of Discord. */
function profileTextIn(field, guildId) {
  if (!guildId) return PROFILE_TEXTS[field];
  const { key, property } = SERVER_TEXTS[field];
  return {
    ...PROFILE_TEXTS[field], key, endpoint: `/guilds/${guildId}/members/@me`,
    read: (client) => ownMember(client, guildId)?.[property],
    keep: (client, value) => { const member = ownMember(client, guildId); if (member) member[property] = value; },
  };
}
/** The text in Discord's form of a value, '' for none; undefined when Discord did not say. */
function profileTextOf(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'string') return (value || '').trim();
  // A standard emoji stands before the status, so it is part of what people read.
  return [value.emoji_id ? '' : value.emoji_name, value.text].filter(Boolean).join(' ').trim();
}
/** What the account shows now, as far as its own connection knows it. */
function profileTextsOf(client) {
  return Object.fromEntries(Object.entries(PROFILE_TEXTS).map(([field, { read }]) => [field, profileTextOf(read(client))]));
}
const shownText = (client, field, guildId) => profileTextOf(profileTextIn(field, guildId).read(client));
/** What single servers show instead, by the id of the server. A nickname that is not in it does not exist, a bio is unknown. */
function serverTextsOf(client) {
  const servers = {};
  for (const guildId of client?.guilds?.cache?.keys?.() || []) {
    const nickname = shownText(client, 'nickname', guildId);
    const bio = shownText(client, 'bio', guildId);
    if (nickname || bio !== undefined) servers[guildId] = { ...(nickname && { nickname }), ...(bio !== undefined && { bio }) };
  }
  return servers;
}
/** The reasons in Discord's answer to a value it does not accept, without the JSON around them. */
function refusedValueReasons(errors) {
  if (!errors || typeof errors !== 'object') return [];
  if (Array.isArray(errors._errors)) return errors._errors.map((item) => item?.message).filter(Boolean);
  return Object.values(errors).flatMap(refusedValueReasons);
}

// The owner's own nicknames, bios and statuses, to choose from in the page.
const PROFILE_LIST_MAX = 1000;
// A rotation does not change the texts more often than this.
const PROFILE_ROTATION_MIN_MS = { bio: 10 * 60_000, status: 5 * 60_000 };
// What a rotation keeps for each account. Renaming and removing an account both use this list.
const PROFILE_ROTATION_ACCOUNT_FIELDS = ['first', 'had', 'problems', 'servers'];
const cleanProfileLines = (lines) => [...new Set((Array.isArray(lines) ? lines : [])
  .map((line) => (typeof line === 'string' ? line.replace(/\s+/g, ' ').trim() : '')).filter(Boolean))];
const profileTextLists = { nickname: [], bio: [], status: [] };
const profileRotations = new Map(); // id → rotation, see below
for (const file of listDataFiles('profile-texts.json')) {
  try {
    const saved = JSON.parse(fs.readFileSync(file.fullPath, 'utf8').replace(/^\uFEFF/, '').trim());
    for (const [field, list] of Object.entries(profileTextLists)) profileTextLists[field] = cleanProfileLines([...list, ...cleanProfileLines(saved?.[field])]).slice(0, PROFILE_LIST_MAX);
    for (const turn of Array.isArray(saved?.turns) ? saved.turns : []) restoreProfileRotation(turn);
  } catch (error) { console.warn(`[profile] the saved texts could not be read from ${file.name}:`, error.message); }
}
/** The lists and the rotations; not as `rotations`, because a file with that name in it is taken for the tasks. */
function profileTextsFile(lists = profileTextLists) {
  return JSON.stringify({ ...lists, turns: [...profileRotations.values()].map(({ timer, runTick, running, ...turn }) => turn) }, null, 2);
}
function persistProfileTexts(lists) {
  const temp = `${PROFILE_TEXTS_FILE}.tmp`;
  try { fs.writeFileSync(temp, profileTextsFile(lists), { mode: 0o600 }); fs.renameSync(temp, PROFILE_TEXTS_FILE); return true; }
  catch (error) { try { fs.rmSync(temp, { force: true }); } catch {} console.warn('[profile] unable to save the texts:', error.message); return false; }
}

// Adds and removes single lines, so that two open pages do not undo each other.
app.post('/api/profile/texts/list', (req, res) => {
  const { field, add, remove } = req.body || {};
  if (!Object.hasOwn(PROFILE_TEXTS, String(field))) return fail(res, new Error('اختر النيكنيم أو البايو أو الستاتس'), 400);
  const lines = cleanProfileLines(add);
  const tooLong = lines.filter((text) => text.length > PROFILE_TEXTS[field].limit);
  const removed = new Set(cleanProfileLines(remove));
  const kept = profileTextLists[field].filter((text) => !removed.has(text));
  const known = new Set([...kept, ...tooLong]);
  const added = lines.filter((text) => !known.has(text));
  const list = [...added, ...kept];
  if (added.length && list.length > PROFILE_LIST_MAX) return fail(res, new Error(`القائمة لا تتسع لأكثر من ${PROFILE_LIST_MAX} نص`), 400);
  if (!persistProfileTexts({ ...profileTextLists, [field]: list })) return fail(res, new Error('تعذر حفظ القائمة على الخادم'), 500);
  profileTextLists[field] = list;
  emitLive('profile.text.list', { field, list });
  return ok(res, { list, added: added.length, known: lines.length - added.length - tooLong.length, tooLong });
});

/** `guildId`: the text changes only in this server. */
async function setProfileText(name, field, text, identity, { quiet = false, guildId = '' } = {}) {
  const { limit, endpoint, key, value, read, keep } = profileTextIn(field, guildId);
  const base = { account: name, field, ...(guildId && { guildId }) };
  const progress = (status, details) => { if (!quiet) emitLive('profile.text.progress', { ...base, status, ...details }); };
  const clientNow = () => clients.get(currentIdentityName(identity))?.client;
  progress('running');
  try {
    if (!identity) throw new Error(`Account is not connected: ${name}`);
    if (text.length > limit) throw new Error(`النص أطول من المسموح (${limit} حرفًا كحد أقصى)`);
    if (guildId && !isGuildMember(identity.name, guildId)) throw new Error('الحساب ليس عضوًا في هذا السيرفر');
    let before;
    const answer = await withProfileWriteLock(identity.name, () => {
      before = profileTextOf(read(clientNow()));
      return discordUserRest(name, endpoint, {
        identity,
        method: 'PATCH',
        body: { [key]: value(text) },
        rateLimitBudgetMs: TAG_RATE_LIMIT_BUDGET_MS,
        onRateLimit: (waitMs) => progress('running', { message: `طلب Discord الانتظار ${Math.ceil(waitMs / 1000)} ثانية، ثم نكمل تلقائيًا` }),
      });
    });
    // Discord may tidy a text up, so its answer is what the account shows now. It
    // failed only if the old text is still there, or none. The answer can also hold the
    // token of the account: nothing else of it is used.
    const shown = answer?.[key] === undefined ? value(text) : answer[key];
    const now = profileTextOf(shown);
    if (now !== text && (now === before || !now)) throw new Error('استلم Discord الطلب لكنه لم يغيّر النص');
    // The page shows the new text at once, not only after the event from Discord.
    const client = clientNow();
    if (client?.user) keep(client, shown);
    const result = { ok: true, ...base, text: now, before };
    progress('done', result);
    return result;
  } catch (error) {
    const waitMs = error?.status === 429 ? discordRetryAfterMs(error) : 0;
    const message = waitMs ? `Discord يحد من هذا التغيير الآن؛ أعد المحاولة بعد ${Math.ceil(waitMs / 1000)} ثانية`
      : field === 'nickname' && Number(error?.code) === 50013 ? 'السيرفر لا يسمح لهذا الحساب بتغيير النيكنيم'
        : refusedValueReasons(error?.rawError?.errors).join(' — ') || discordErrorDetails(error, 'فشل التغيير');
    const result = { ok: false, ...base, error: redact(message), retryAfterMs: waitMs, needsOwner: !!extractCaptchaPayload(error) };
    console.warn(`[profile] the ${field} of ${name}${guildId ? ` in the server ${guildId}` : ''} was not changed: ${result.error}`);
    progress('failed', result);
    return result;
  }
}

// --- Changing the texts of several accounts --------------------------------
// One account after another and on the server: the page only follows the live events, so
// it can be closed meanwhile. An account that Discord refuses does not stop the others.
let profileRun = null; // the latest change: { id, active, stopping, fields, accounts, total, done, current, nextAt, cooldownMs }
let profileRunStop = null; // ends the pause between two accounts
let profileRunResults = []; // what became of each text of this change
/** `wanted`: account → its texts, { field, text, guildId } each. */
function startProfileRun(wanted, cooldownMs) {
  const queue = [...wanted].map(([name, texts]) => ({ name, texts, identity: captureAccountIdentity(name) }));
  const fields = Object.keys(PROFILE_TEXTS).filter((field) => queue.some(({ texts }) => texts.some((change) => change.field === field)));
  const run = { id: crypto.randomUUID(), active: true, stopping: false, fields, accounts: queue.map(({ name }) => name), total: queue.length, done: 0, current: null, nextAt: null, cooldownMs };
  const changed = () => emitLive('profile.text.run', { run: { ...run } });
  const results = [];
  const stop = new AbortController();
  profileRun = run;
  profileRunStop = stop;
  profileRunResults = results;
  changed();

  const work = async () => {
    for (const [index, { name, texts, identity }] of queue.entries()) {
      const nameNow = () => (identity ? currentIdentityName(identity) : name);
      if (index && nameNow()) {
        run.current = nameNow();
        await coolDown(run, changed, stop.signal);
      }
      if (run.stopping) return;
      if (nameNow()) { // Otherwise the account was removed meanwhile.
        run.current = nameNow();
        changed();
        for (const [step, { field, text, guildId }] of texts.entries()) {
          if (step) await applyHumanStepPause(nameNow() || name, 'profileStep', 550);
          results.push(await setProfileText(nameNow() || name, field, text, identity, { guildId }));
        }
      }
      run.done += 1;
    }
  };
  work().catch((error) => console.error('[profile] change failed:', redact(error?.message || error))).finally(() => {
    Object.assign(run, { active: false, current: null, nextAt: null });
    if (profileRunStop === stop) profileRunStop = null;
    console.log(`[profile] ${fields.join(', ')}: ${results.filter((result) => result.ok).length} of ${results.length} texts changed, ${run.done} of ${run.total} accounts done`);
    changed();
  });
  return run;
}
/** An account in the results gets its new name, or goes out of them when it is removed. */
function renameInProfileRun(oldName, newName) {
  if (!profileRun?.accounts.includes(oldName)) return;
  profileRun.accounts = profileRun.accounts.flatMap((name) => (name !== oldName ? [name] : newName ? [newName] : []));
  // The same list: a change that is running goes on adding to it.
  const kept = profileRunResults.flatMap((result) => (result.account !== oldName ? [result] : newName ? [{ ...result, account: newName }] : []));
  profileRunResults.splice(0, Infinity, ...kept);
  emitLive('profile.text.run', { run: { ...profileRun }, results: profileRunResults });
}
app.post('/api/profile/texts/apply', (req, res) => {
  // An empty text removes what the account has, so a missing one is no change at all.
  const changes = (Array.isArray(req.body?.changes) ? req.body.changes : []).filter((change) => typeof change?.text === 'string').map((change) => {
    const field = String(change.field);
    return { account: String(change.account || '').trim(), field, text: change.text.trim(), guildId: Object.hasOwn(SERVER_TEXTS, field) ? String(change.guildId || '') : '' };
  });
  if (changes.some(({ field }) => !Object.hasOwn(PROFILE_TEXTS, field))) return fail(res, new Error('اختر النيكنيم أو البايو أو الستاتس'), 400);
  const accounts = cleanAccounts(changes.map(({ account }) => account));
  if (!accounts.length) return fail(res, new Error('حدد حساباً واحداً على الأقل'), 400);
  // A nickname always belongs to a server.
  if (changes.some(({ field, guildId }) => (guildId ? !/^\d+$/.test(guildId) : field === 'nickname'))) return fail(res, new Error('اختر السيرفر أولًا'), 400);
  if (profileRun?.active) return fail(res, new Error('يعمل تغيير آخر الآن. انتظر انتهاءه أو أوقفه.'), 409);
  // A text that is there twice counts once, the last one.
  const textsOf = (name) => [...new Map(changes.filter(({ account }) => account === name).map(({ account, ...change }) => [change.field, change])).values()];
  return ok(res, { run: startProfileRun(new Map(accounts.map((name) => [name, textsOf(name)])), cooldownMsOf(req.body?.cooldownSeconds)) });
});
app.post('/api/profile/texts/stop', (_req, res) => {
  if (profileRun?.active) {
    profileRun.stopping = true;
    profileRunStop?.abort();
    emitLive('profile.text.run', { run: { ...profileRun } });
  }
  return ok(res, { run: profileRun });
});
app.post('/api/profile/texts/clear', (_req, res) => {
  if (!profileRun?.active) { profileRun = null; profileRunResults = []; }
  return ok(res, { run: profileRun, results: profileRunResults });
});

// --- Rotation of bio and status --------------------------------------------
// Gives each account another text every so often. The nickname is not in it: the owner
// wants it to stay until it is changed by hand. The page sends the texts to take from.
const PROFILE_ROTATION_FAILURES = 3; // in a row; then the account waits for the owner
function cleanProfileRotation({ id, field, accounts, texts, intervalMs, cooldownMs, randomOrder, nextAt, paused, first, had, problems, servers }) {
  const { limit } = PROFILE_TEXTS[field];
  return {
    id: String(id), field, accounts: cleanAccounts(accounts),
    texts: cleanProfileLines(texts).filter((text) => text.length <= limit).slice(0, PROFILE_LIST_MAX),
    intervalMs: Math.max(PROFILE_ROTATION_MIN_MS[field], taskIntervalMs(intervalMs, 3_600_000)),
    cooldownMs: cooldownMsOf(cooldownMs / 1000), // between two accounts of one step
    randomOrder: randomOrder !== false, nextAt: Number(nextAt) || Date.now(), paused: paused === true,
    first: { ...first }, // account → the text that it gets before those from `texts`
    had: { ...had }, // account → the numbers of the texts it had in this round, the last one at the end
    problems: { ...problems }, // account → { error, at, failures, until, held }
    servers: { ...servers }, // account → the server in which its bio changes; the others change in all of Discord
  };
}
function restoreProfileRotation(saved) {
  if (!saved?.id || profileRotations.has(saved.id) || !Object.hasOwn(PROFILE_ROTATION_MIN_MS, String(saved.field))) return;
  const rotation = cleanProfileRotation(saved);
  if (rotation.accounts.length && rotation.texts.length > 1) profileRotations.set(rotation.id, rotation);
}
/** For the page: how many texts there are instead of all of them. */
function publicProfileRotations() {
  return [...profileRotations.values()].map(({ id, field, accounts, texts, intervalMs, randomOrder, nextAt, paused, running, problems, servers }) => (
    { id, field, accounts, texts: texts.length, intervalMs, randomOrder, nextAt, paused, running: !!running, problems, servers }));
}
/** `changed` is what an account shows from now on. */
function announceProfileRotations(changed) { emitLive('profile.rotations', { rotations: publicProfileRotations(), changed }); }
function saveProfileRotations() { persistProfileTexts(); announceProfileRotations(); }
function endProfileRotation(rotation) {
  clearTimeout(rotation.timer);
  profileRotations.delete(rotation.id);
}
/** Takes accounts out; a rotation without any account ends. Returns whether something changed. */
function leaveProfileRotations(names, isMeant = () => true) {
  let changed = false;
  for (const rotation of [...profileRotations.values()].filter(isMeant)) {
    const rest = rotation.accounts.filter((name) => !names.includes(name));
    if (rest.length === rotation.accounts.length) continue;
    changed = true;
    rotation.accounts = rest;
    for (const field of PROFILE_ROTATION_ACCOUNT_FIELDS) for (const name of names) delete rotation[field][name];
    if (!rest.length) endProfileRotation(rotation);
  }
  return changed;
}
function renameInProfileRotations(oldName, newName) {
  const own = [...profileRotations.values()].filter((rotation) => rotation.accounts.includes(oldName));
  for (const rotation of own) {
    rotation.accounts = rotation.accounts.map((name) => (name === oldName ? newName : name));
    for (const field of PROFILE_ROTATION_ACCOUNT_FIELDS) {
      if (rotation[field][oldName] === undefined) continue;
      rotation[field][newName] = rotation[field][oldName];
      delete rotation[field][oldName];
    }
  }
  if (own.length) saveProfileRotations();
}
function scheduleProfileRotation(rotation, earliestAt = 0) {
  clearTimeout(rotation.timer);
  if (rotation.paused || rotation.running || profileRotations.get(rotation.id) !== rotation) return;
  rotation.nextAt = Math.max(rotation.nextAt, earliestAt);
  rotation.runTick = () => runProfileRotation(rotation);
  startTaskTimer(rotation, timerDelay(rotation.nextAt - Date.now()));
}
/** The saved ones go on once the accounts are connected again, but not all at the first moment. */
function startSavedProfileRotations() {
  for (const rotation of profileRotations.values()) scheduleProfileRotation(rotation, Date.now() + 60_000);
}

const shownInRotation = ({ field, servers }, name) => shownText(getClient(name), field, servers[name]);
// Each account goes through all the texts before one comes again. In a random order it
// gets, if possible, none that another account of the rotation shows.
function takeProfileText(rotation, name) {
  const { texts, first, accounts } = rotation;
  const shownBy = (account) => shownInRotation(rotation, account);
  const now = shownBy(name);
  if (first[name]) {
    const text = first[name];
    delete first[name];
    if (texts.includes(text)) rotation.had[name] = [texts.indexOf(text)];
    if (text !== now) return text;
  }
  const had = (Array.isArray(rotation.had[name]) ? rotation.had[name] : []).filter((number) => Number.isInteger(number) && number >= 0 && number < texts.length);
  if (!rotation.randomOrder) {
    const next = (had.length ? had.at(-1) + 1 : accounts.indexOf(name)) % texts.length;
    rotation.had[name] = [next];
    return texts[next];
  }
  const others = new Set(accounts.filter((account) => account !== name).map(shownBy));
  const numbers = texts.map((_, number) => number).filter((number) => texts[number] !== now);
  const fresh = numbers.filter((number) => !had.includes(number));
  const free = fresh.length ? fresh : numbers;
  const own = free.filter((number) => !others.has(texts[number]));
  const from = own.length ? own : free;
  const next = from[crypto.randomInt(from.length)];
  rotation.had[name] = fresh.length ? [...had, next] : [next];
  return texts[next];
}
async function changeByRotation(rotation, name) {
  const { field, problems, servers } = rotation;
  const guildId = servers[name];
  const text = takeProfileText(rotation, name);
  if (text === shownInRotation(rotation, name)) return; // It shows this one already.
  const result = await setProfileText(name, field, text, captureAccountIdentity(name), { quiet: true, guildId });
  if (!rotation.accounts.includes(name)) return;
  if (result.ok) delete problems[name];
  else if (clients.has(name)) {
    // Waiting for Discord's limit is no failure. What only the owner can confirm is not tried again.
    const failures = (problems[name]?.failures || 0) + (result.retryAfterMs ? 0 : 1);
    problems[name] = {
      error: result.error, at: Date.now(), failures,
      until: result.retryAfterMs ? Date.now() + result.retryAfterMs : 0,
      held: result.needsOwner || failures >= PROFILE_ROTATION_FAILURES,
    };
  }
  announceProfileRotations(result.ok ? { account: name, field, text: result.text, guildId } : undefined);
}
async function runProfileRotation(rotation) {
  const isCurrent = () => profileRotations.get(rotation.id) === rotation && !rotation.paused;
  if (rotation.running || !isCurrent()) return;
  // One timer cannot wait longer than 24 days.
  if (rotation.nextAt - Date.now() > 1000) { scheduleProfileRotation(rotation); return; }
  const isDue = (name) => rotation.accounts.includes(name) && clients.has(name) && !rotation.problems[name]?.held && !(rotation.problems[name]?.until > Date.now());
  const startedAt = Date.now();
  const names = rotation.accounts.filter(isDue);
  const anyConnected = rotation.accounts.some((name) => clients.has(name));
  rotation.running = true;
  if (names.length) announceProfileRotations();
  try {
    for (const [index, name] of names.entries()) {
      if (index) await pauseUnlessStopped(rotation.cooldownMs);
      if (!isCurrent()) break;
      if (isDue(name)) await changeByRotation(rotation, name);
    }
  } finally {
    rotation.running = false;
    // `next` was pressed or the rotation was continued meanwhile: then that time counts.
    if (rotation.nextAt <= startedAt) rotation.nextAt = Math.max(startedAt + (anyConnected ? rotation.intervalMs : 0), Date.now() + 60_000);
    scheduleProfileRotation(rotation);
    saveProfileRotations();
  }
}

app.post('/api/profile/rotation/start', (req, res) => {
  const { field, changes, texts, intervalMs, cooldownSeconds, randomOrder } = req.body || {};
  if (!Object.hasOwn(PROFILE_ROTATION_MIN_MS, String(field))) return fail(res, new Error('التدوير للبايو والستاتس فقط، والنيكنيم يبقى ثابتًا'), 400);
  const wanted = (Array.isArray(changes) ? changes : []).filter((change) => change?.account);
  const accounts = cleanAccounts(wanted.map(({ account }) => account));
  if (!accounts.length) return fail(res, new Error('حدد حساباً واحداً على الأقل'), 400);
  if (taskIntervalMs(intervalMs, 0) < PROFILE_ROTATION_MIN_MS[field]) return fail(res, new Error(`أقصر فاصل لهذا التدوير ${PROFILE_ROTATION_MIN_MS[field] / 60_000} دقائق`), 400);
  // What the rows of the page show comes first.
  const first = Object.fromEntries(wanted.map(({ account, text }) => [String(account).trim(), cleanProfileLines([text])[0]])
    .filter(([, text]) => text && text.length <= PROFILE_TEXTS[field].limit));
  const servers = Object.fromEntries(wanted.filter(({ guildId }) => field === 'bio' && /^\d+$/.test(guildId)).map(({ account, guildId }) => [String(account).trim(), String(guildId)]));
  const rotation = cleanProfileRotation({ id: crypto.randomUUID(), field, accounts, texts, intervalMs, cooldownMs: cooldownMsOf(cooldownSeconds), randomOrder, first, servers });
  if (rotation.texts.length < 2) return fail(res, new Error('التدوير يحتاج نصين مختلفين على الأقل'), 400);
  // An account is in one rotation of a kind; the new one replaces the old one.
  leaveProfileRotations(accounts, (other) => other.field === field);
  profileRotations.set(rotation.id, rotation);
  scheduleProfileRotation(rotation);
  saveProfileRotations();
  return ok(res, { rotations: publicProfileRotations() });
});
/** The addresses that change a running rotation. */
function changeProfileRotation(path, change) {
  app.post(path, (req, res) => {
    const rotation = profileRotations.get(String(req.body?.id || ''));
    if (!rotation) return fail(res, new Error('هذا التدوير لم يعد موجودًا'), 404);
    change(rotation, req.body);
    saveProfileRotations();
    return ok(res, { rotations: publicProfileRotations() });
  });
}
changeProfileRotation('/api/profile/rotation/pause', (rotation, { paused }) => {
  rotation.paused = paused !== false;
  if (rotation.paused) clearTimeout(rotation.timer);
  else scheduleProfileRotation(rotation);
});
// Now instead of at the next step, also for the accounts that waited for the owner.
changeProfileRotation('/api/profile/rotation/next', (rotation) => {
  for (const [name, problem] of Object.entries(rotation.problems)) if (problem?.held) delete rotation.problems[name];
  if (rotation.running) return;
  rotation.paused = false;
  rotation.nextAt = Date.now();
  scheduleProfileRotation(rotation);
});
changeProfileRotation('/api/profile/rotation/stop', endProfileRotation);
changeProfileRotation('/api/profile/rotation/remove-accounts', (rotation, { accounts }) => leaveProfileRotations(cleanAccounts(accounts), (other) => other === rotation));

// The dashboard reads every API answer as JSON, also for a wrong address, a
// broken body or an unexpected error.
app.use('/api', (_req, res) => fail(res, new Error('Unknown API address'), 404));
app.use('/api', (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error?.status || error?.statusCode);
  if (status === 413) return fail(res, new Error('حجم البيانات المرسلة أكبر من المسموح'), 413);
  if (status >= 400 && status < 500) return fail(res, new Error('Invalid request body'), status);
  console.error('[api] unexpected error:', safeErrorSummary(error));
  return fail(res, new Error('حدث خطأ غير متوقع في الخادم'), 500);
});
app.get('/{*splat}', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', (error) => {
    // Going on would log every account in a second time, without a page to control it.
    if (error) { console.error(`Voice Studio cannot listen on port ${PORT}: ${error.message}`); process.exit(1); }
    console.log(`Voice Studio listening on http://localhost:${PORT}`); logDeviceCatalogStatus(); refreshWebBuildNumber().then((build) => console.log('[devices] Discord web build: ' + (build ?? 'not read, fallback in use'))); setInterval(() => refreshWebBuildNumber(), 6 * 60 * 60 * 1000).unref?.(); console.log(`[storage] dataDir=${DATA_DIR}; accountFile=${resolveDataFile('accounts.enc')}; activeTokensFile=${ACTIVE_TOKENS_FILE}; failedTokensFile=${FAILED_TOKENS_FILE}`); persistAccountSnapshots(); setInterval(() => { try { reconcileVoiceSessions(); } catch (error) { console.warn('[voice] session reconciliation failed:', error.message); } }, VOICE_RECONCILE_INTERVAL_MS).unref?.(); startVoiceWatchdog(); startupRestorePromise = restoreStartupState(); startupRestorePromise.catch((error) => console.warn('[restore] restore failed:', redact(error?.message || error))).then(startSavedProfileRotations);
  });
  const persistBeforeExit = () => { try { humanSuite.flushIdentity(); persistConnectedAccounts(); persistAccountSnapshots(); persistSessions(); persistAutomationTasks(); persistPlayingSessions(); } catch (error) { console.warn('[storage] final persistence failed:', error.message); } };
  process.once('SIGTERM', () => { persistBeforeExit(); process.exit(0); });
  process.once('SIGINT', () => { persistBeforeExit(); process.exit(0); });
}

module.exports = { runPostJoinSteps, normalizeConnectedAccountNames, setAccountGuildTag, captureAccountIdentity, currentIdentityName, withProfileWriteLock, pendingServerJoins, discordPreflightError, isPermanentConnectionError, connectionFailureMessage, connectOneWithRetry, app, clients, accountLimit: limit, parseAccountLimit, voiceSessions, rotations, stateCycles, stateCycleStateForAccount, nextStateIndex, compactStateHistory, recordSuccessfulCycleState, getRateLimitBucket, pruneRateLimitBuckets, reserveAccountConnectSlots, releaseAccountConnectSlots, playingSessions, stopPlayingSession, schedulePlaying, startAllPlayingSessions, addPlayingAccounts, stopAllPlayingSessions, handlePlayingDiscordCommand, parseRotationChannelIds, startDiscordAccountRotation, removeAccountFromAutomationTasks, rotationTasksForAccount, rotationAccountPaused, rotationAccountDeadline, dueRotationAccounts, scheduleRotationTask, setRotationAccountPaused, resumeRotationAccount, rotationControlledAccounts, isAccountManagedByActiveStateCycle, expectedMediaStateIsPresent, taskConflict, operationKey, beginAccountOperation, operationIsCurrent, endAccountOperation, sendVoiceOp, sendVoiceOpConfirmed, validateTarget, validateMediaTarget, voiceFailureHints, mediaJoinDiagnostics, installVoiceEventFilter, confirmLiveMediaTarget, voiceConnectionChannelId, compactPrimaryVoiceClosingListeners, hardenVoiceConnection, cleanupPrimaryStreamAttempt, guardVoiceWebSocketTeardown, safeErrorSummary, buildAccountSnapshot, primaryMediaRetryError, recordPrimaryMediaFailure, primaryMediaFailures, startSyntheticStream, stopSyntheticStream, registerAccountStreamer, mediaStreamers, mediaQueueSnapshot, enqueueGlobalMediaStart, ensureSyntheticVideo, normalizeExclusiveVoiceState, voiceRecoveryState, retryableError, isCaptchaChallengeError, retryMediaTransportImmediately, primaryMediaTransportIsActive, mediaWatchdogReadiness, mediaTransportReadyForTarget, syntheticStreams, waitForPrimaryVideoReady, waitForWebRtcReady, waitForMediaReadiness, withTimeout, clearVoiceFlags, cleanAccountRecords, saveReadableAccountJson, saveAccounts, loadAccounts, cleanPlayingSteps, sendPlayingPhrase, randomRotationTargets, playPrimaryMediaAndWait, taskHasAccountElsewhere, automationAccountCheck, projectGatewayVoiceState, buildClientSnapshots, buildVoiceGuildCatalog, buildPlayingChannelCatalog, invalidateVoiceGuildCatalog, scheduleCatalogEvent, liveEvents, isRecoverableDiscordInteractionError };
Object.assign(module.exports, { clearPrimaryMediaFailure, discordRetryAfterMs, failureResultFromError, isHardMediaFailure, isRateLimitFailure, resetFailedCameraState, retryDelayWithJitter, pendingVoiceLeaves, queuePendingVoiceLeave, clearPendingVoiceLeave, flushPendingVoiceLeavesForAccount, requestVoiceLeave, primaryVoiceTransportReady, cleanupTimedOutPrimaryVoice, ensurePrimaryVoiceConnectionReady });
Object.assign(module.exports, { primaryMediaTransportCheck });
Object.assign(module.exports, { dedicatedMediaFallbackAllowed });
Object.assign(module.exports, { releasePrimaryVoiceForStreamer });
Object.assign(module.exports, { isNativeAddonFailure, loadNativeWebRtcAddon, loadNativeStreamerAddon });
Object.assign(module.exports, { mediaTransportMode: MEDIA_TRANSPORT_MODE });
Object.assign(module.exports, { mediaResetRequired, startVoiceWatchdog, runVoiceWatchdog, reconcileVoiceSessions });
Object.assign(module.exports, { moveAccount, moveRotationAccount, validateRotationTargetsForAccounts, rotationResumeChannel, loadAutomationTasks, restorePendingVoiceLeaves, persistAutomationTasks, withAutomationTaskPersistenceSuppressed, acquireAutomationCommandLock, acquireAutomationCommandLocks });

Object.assign(module.exports, { parseTimedRoomCommand, startTimedRoomOverride, finishTimedRoomOverride });

Object.assign(module.exports, { timedRoomConflict, restoreTimedRoomOverride, classifyTimedRoomDeparture });
Object.assign(module.exports, { connectedTimedRoomAccounts });
Object.assign(module.exports, { isInvalidCredentialError, isInvalidCredentialClose });
Object.assign(module.exports, { removeAccountsOfRefusedToken, restoreStartupState });
Object.assign(module.exports, { normalizeDiscordTokenInput, connectionTokenKey, formatDiscordConnectionError });
Object.assign(module.exports, { watchdogRotation, wakePlaying, loginLibrarySupportsDave, createAccountStreamer, closeStreamer, keyBelongsToAccount });
Object.assign(module.exports, { listDataFiles, renameAccountRecordMap, removeAccountRecordByName, uniqueSavedAccountName, renamePersistedAccount, forgetPersistedAccount, persistConnectedAccounts, retryOfflineAccounts });
