'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PROFILE_STORE_PATH = path.join(__dirname, 'discord-client-profiles.json');

// Values checked on 2026-12-28 (UTC) against public sources:
//  - Chrome stable 160.0.8195.45 (Windows and macOS): Google Version History API.
//  - Microsoft Edge stable 159.0.4402.78: Microsoft Edge Stable release notes (2026-12-21).
//  - Firefox stable 162.0.2: Mozilla Firefox release notes (2026-12-21).
//  - Safari 27.0 / macOS 27.3.1: Apple security releases & Safari release notes (2026-12).
//  - Discord web build number 700817: BUILD_NUMBER in the discord.com/login page.
// The web build number applies to every browser entry.
// The legacy Discord desktop client entry (win10-discord-130: 1.0.9175 / Electron 33.2.0 /
// build 348920) predates the March 2026 DAVE E2EE requirement and is kept only for backwards
// compatibility with existing stored devices (selectable: false excludes it from random picks).
// The id names a device family, not a version. Stored devices find their entry by id.
const PROFILE_CATALOG = [
  {
    id: 'win10-chrome-131',
    os: 'Windows',
    osVersion: '10',
    browser: 'Chrome',
    browserVersion: '160.0.8195.45',
    browserUserAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
    clientBuildNumber: 700817,
    locale: 'en-US',
    timezone: 'America/New_York',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'win10-edge-131',
    os: 'Windows',
    osVersion: '10',
    browser: 'Edge',
    browserVersion: '159.0.4402.78',
    browserUserAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
    clientBuildNumber: 700817,
    locale: 'en-GB',
    timezone: 'Europe/London',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'win10-discord-130',
    // Legacy pre-DAVE desktop client entry: excluded from random selection for new accounts.
    selectable: false,
    os: 'Windows',
    osVersion: '10.0.19045',
    osArch: 'x64',
    appArch: 'x64',
    osSdkVersion: '19045',
    browser: 'Discord Client',
    clientVersion: '1.0.9175',
    browserVersion: '33.2.0',
    browserUserAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9175 Chrome/130.0.6723.137 Electron/33.2.0 Safari/537.36',
    clientBuildNumber: 348920,
    hasClientMods: false,
    locale: 'ar',
    timezone: 'Africa/Cairo',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'macos-chrome-131',
    os: 'Mac OS X',
    osVersion: '14.7.1',
    browser: 'Chrome',
    browserVersion: '160.0.8195.45',
    browserUserAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
    clientBuildNumber: 700817,
    locale: 'en-US',
    timezone: 'America/Los_Angeles',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'macos-safari-18',
    os: 'Mac OS X',
    osVersion: '27.3.1',
    browser: 'Safari',
    browserVersion: '27.0',
    browserUserAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15',
    clientBuildNumber: 700817,
    locale: 'en-US',
    timezone: 'America/New_York',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'linux-firefox-133',
    os: 'Linux',
    // Firefox does not report a distribution or kernel version, so none is claimed.
    osVersion: '',
    browser: 'Firefox',
    browserVersion: '162.0.2',
    browserUserAgent:
      'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0',
    clientBuildNumber: 700817,
    locale: 'en-US',
    timezone: 'Europe/Berlin',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
];

/**
 * Bumped whenever a catalog value changes. A device stores the revision it was made
 * from; when the catalog moves on, the version fields of the device are refreshed the
 * next time the account connects (identity fields such as OS, locale, time zone and
 * device id are never changed).
 */
const CATALOG_REVISION = 4;

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function hashKey(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('hex');
}

/**
 * A 16-character hex value is a key that the server makes for an account that
 * has no name yet (hash of its token). Names of that shape would take such a key
 * and share its device, so the server refuses them as account names.
 */
function isReservedAccountName(name) {
  return /^[a-f0-9]{16}$/i.test(String(name || '').trim());
}

function normalizeAccountKey(accountKey) {
  const raw = String(accountKey || '').trim();
  if (!raw) return '';
  // Keys of unnamed accounts are passed through unchanged. Names of this shape
  // are refused by the server (see isReservedAccountName), so the two never meet.
  if (/^[a-f0-9]{16}$/i.test(raw)) return raw.toLowerCase();
  return hashKey(raw).slice(0, 16);
}

// What an account without a name is stored under.
const DEFAULT_ACCOUNT_KEY = 'default-account';

/** The key under which everything here keeps an account. */
function accountStoreKey(accountKey) {
  return normalizeAccountKey(accountKey) || DEFAULT_ACCOUNT_KEY;
}

/** Replaces the file as a whole. Like the other files with account data, only the app's own user can read it. */
function writePrivateJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/** The same file as writePrivateJson, written without blocking the event loop. */
async function writeTextPrivate(filePath, text) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  await fs.promises.writeFile(tmpPath, text, { mode: 0o600 });
  await fs.promises.rename(tmpPath, filePath);
}

/** The Cookie header a request of this account sends, built from the cookies in its stored context. */
function cookieHeaderOf(ctx) {
  const parts = [];
  if (ctx?.cookies?.__dcfduid) parts.push(`__dcfduid=${ctx.cookies.__dcfduid}`);
  if (ctx?.cookies?.__sdcfduid) parts.push(`__sdcfduid=${ctx.cookies.__sdcfduid}`);
  if (ctx?.cookies?.extra && typeof ctx.cookies.extra === 'object') {
    for (const [k, v] of Object.entries(ctx.cookies.extra)) {
      if (k && v !== undefined && v !== null && String(v) !== '') parts.push(`${k}=${v}`);
    }
  }
  return parts.length > 0 ? parts.join('; ') : (ctx?.cookies?.rawHeader || '');
}

/**
 * توزيع لوغاريتمي طبيعي (Log-Normal) لمحاكاة التباطؤ البشري الطبيعي وتجنب القيم السالبة أو الثابتة
 */
function standardNormal() {
  let u1 = Math.random();
  const u2 = Math.random();
  if (u1 <= 1e-12) u1 = 1e-12;
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function logNormalDelay(baseMs, sigma = 0.35, minMs = 200, maxMs = 900000) {
  const base = Math.max(50, Number(baseMs) || 50);
  const s = clamp(Number(sigma) || 0.3, 0.05, 1.2);
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  const mu = Math.log(base) - 0.5 * s * s;
  // Redraw values outside the limits instead of clamping them: clamping piles
  // the whole tail onto the two limits, which no human pace looks like.
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const value = Math.exp(mu + s * standardNormal());
    if (value >= lo && value <= hi) return Math.round(value);
  }
  return Math.round(clamp(Math.exp(mu + s * standardNormal()), lo, hi));
}

/**
 * Reads the Discord cookies from a fetch response. Discord sets them on its
 * first answers, and a real browser keeps sending them afterwards.
 */
function cookiesFromResponse(response) {
  const lines = typeof response?.headers?.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const found = {};
  for (const line of lines) {
    const match = /^(__dcfduid|__sdcfduid)=([^;]*)/.exec(String(line || ''));
    // A real Discord cookie is short; a longer value is not stored.
    if (match && match[2] && match[2].length <= 512) found[match[1]] = match[2];
  }
  return found;
}

/**
 * Headers of a browser loading the Discord web page (a document navigation). Only
 * the browser profiles use them: how the desktop client loads that page is not
 * verified, so its page load is not simulated.
 */
function buildPageHeadersForProfile(profile) {
  const p = profile || PROFILE_CATALOG[0];
  return {
    'User-Agent': p.browserUserAgent,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': buildAcceptLanguage(p.locale || 'en-US'),
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
    ...buildSecChUaHeaders(p),
  };
}

/**
 * Gets the cookies that Discord sets when its web page is loaded. Discord sets
 * __dcfduid and __sdcfduid on that page, not on API answers, so an account that
 * has none yet loads the page once before its first API call. Returns only the
 * cookies Discord actually sent (possibly none); a failure is not an error here.
 */
async function fetchDiscordWebCookies(profile, options = {}) {
  // Not simulated for the desktop profile: its page load is not verified (see buildPageHeadersForProfile).
  if (String(profile?.browser || '').toLowerCase() === 'discord client') return {};
  const fetchImpl = options.fetchImpl || fetch;
  try {
    const response = await fetchImpl('https://discord.com/login', {
      method: 'GET',
      headers: buildPageHeadersForProfile(profile),
      // Read the answer that sets the cookies, not the page it redirects to.
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs || 10000),
    });
    return cookiesFromResponse(response);
  } catch {
    return {};
  }
}

/**
 * Reads an optional device catalog from a JSON file, so that the Discord client
 * versions can be updated without a code change. The file holds the whole catalog:
 * { "revision": 2, "reviewedAt": "2026-12-01", "catalog": [ ...entries... ] }.
 * Returns the options for createHumanBehaviorSuite, or {} if there is no usable file.
 */
function loadCatalogOverride(filePath, warn = console.warn) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entries = Array.isArray(parsed?.catalog)
      ? parsed.catalog.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.browserUserAgent === 'string' && typeof entry.browser === 'string' && typeof entry.os === 'string')
      : [];
    if (entries.length === 0) {
      warn(`[devices] ${path.basename(filePath)} has no usable entries; the built-in catalog is used`);
      return {};
    }
    return {
      catalog: entries,
      catalogRevision: Number.isFinite(parsed.revision) ? parsed.revision : CATALOG_REVISION,
      catalogReviewedAt: typeof parsed.reviewedAt === 'string' ? parsed.reviewedAt : null,
    };
  } catch (error) {
    warn(`[devices] ${path.basename(filePath)} could not be read (${error.message}); the built-in catalog is used`);
    return {};
  }
}

/** Hour of the day, with minutes as a fraction, on the clock of a time zone (server clock if unknown). */
function localHourIn(date, timeZone) {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour: 'numeric',
        minute: 'numeric',
        hourCycle: 'h23',
      }).formatToParts(date);
      const hour = Number(parts.find((part) => part.type === 'hour')?.value);
      const minute = Number(parts.find((part) => part.type === 'minute')?.value);
      if (Number.isFinite(hour) && Number.isFinite(minute)) return hour + minute / 60;
    } catch {
      // An unknown time zone falls back to the server clock below.
    }
  }
  return date.getHours() + date.getMinutes() / 60;
}

function sleep(ms) {
  const delay = Math.max(0, Math.round(Number(ms) || 0));
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function buildAcceptLanguage(locale = 'en-US') {
  const raw = String(locale || 'en-US').trim() || 'en-US';
  const lower = raw.toLowerCase();
  if (lower === 'ar' || lower.startsWith('ar-')) {
    return raw === 'ar' ? 'ar,en-US;q=0.9,en;q=0.8' : `${raw},ar;q=0.9,en-US;q=0.8,en;q=0.7`;
  }
  if (lower === 'en-us') return 'en-US,en;q=0.9';
  if (lower === 'en') return 'en,en-US;q=0.9';
  const baseLang = raw.split('-')[0];
  if (baseLang && baseLang.toLowerCase() !== 'en') {
    return `${raw},${baseLang};q=0.9,en-US;q=0.8,en;q=0.7`;
  }
  return `${raw},${baseLang || 'en'};q=0.9,en-US;q=0.8`;
}

function resolveSecChUaPlatform(osName = '') {
  const lower = String(osName || '').toLowerCase();
  if (lower.includes('mac')) return '"macOS"';
  if (lower.includes('linux')) return '"Linux"';
  if (lower.includes('android')) return '"Android"';
  if (lower.includes('ios')) return '"iOS"';
  return '"Windows"';
}

function buildSecChUaHeaders(profile, options = {}) {
  const p = profile || PROFILE_CATALOG[0];
  const browser = String(p.browser || '').trim();
  const browserLower = browser.toLowerCase();
  const ua = String(p.browserUserAgent || '');
  const mobile = String(p.platform || '').toLowerCase() === 'mobile' ? '?1' : '?0';
  const platform = resolveSecChUaPlatform(p.os);
  const includeUndefinedClear = Boolean(options.includeUndefinedClear);

  if (browserLower === 'chrome') {
    const major = String(p.browserVersion || '').split('.')[0] || (ua.match(/Chrome\/(\d+)/i)?.[1] || '131');
    return {
      'sec-ch-ua': `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
      'sec-ch-ua-mobile': mobile,
      'sec-ch-ua-platform': platform,
    };
  }
  if (browserLower === 'edge') {
    const major = String(p.browserVersion || '').split('.')[0] || (ua.match(/Edg\/(\d+)/i)?.[1] || '131');
    return {
      'sec-ch-ua': `"Microsoft Edge";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
      'sec-ch-ua-mobile': mobile,
      'sec-ch-ua-platform': platform,
    };
  }
  if (browserLower === 'discord client') {
    const major = ua.match(/Chrome\/(\d+)/i)?.[1] || '130';
    return {
      'sec-ch-ua': `"Not?A_Brand";v="99", "Chromium";v="${major}"`,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': platform,
    };
  }

  // Firefox and Safari do not send Sec-CH-UA headers. Client options clear them with
  // undefined values, which discord.js-selfbot-v13 deletes before sending.
  if (includeUndefinedClear) {
    return {
      'sec-ch-ua': undefined,
      'sec-ch-ua-mobile': undefined,
      'sec-ch-ua-platform': undefined,
    };
  }
  return {};
}

function buildSuperPropertiesObject(profile) {
  const p = profile || PROFILE_CATALOG[0];
  const isDiscordClient = String(p.browser || '').toLowerCase() === 'discord client';
  const payload = {
    os: p.os,
    browser: p.browser,
    device: p.device || '',
    system_locale: p.locale || 'en-US',
    browser_user_agent: p.browserUserAgent,
    browser_version: p.browserVersion,
    os_version: p.osVersion,
    referrer: '',
    referring_domain: '',
    referrer_current: '',
    referring_domain_current: '',
    release_channel: p.releaseChannel || 'stable',
    client_build_number: Number(p.clientBuildNumber) || 348920,
    client_event_source: null,
  };
  if (isDiscordClient) {
    if (p.clientVersion) payload.client_version = p.clientVersion;
    if (p.osArch) payload.os_arch = p.osArch;
    if (p.appArch) payload.app_arch = p.appArch;
    if (p.osSdkVersion) payload.os_sdk_version = p.osSdkVersion;
    if (p.hasClientMods !== undefined) payload.has_client_mods = Boolean(p.hasClientMods);
  }
  return payload;
}

function buildSuperProperties(profile) {
  return Buffer.from(JSON.stringify(buildSuperPropertiesObject(profile)), 'utf8').toString('base64');
}

function buildHeadersForProfile(profile, extraHeaders = {}, options = {}) {
  const p = profile || PROFILE_CATALOG[0];
  const secChHeaders = buildSecChUaHeaders(p, options);
  const headers = {
    'User-Agent': p.browserUserAgent,
    'accept-language': buildAcceptLanguage(p.locale || 'en-US'),
    'x-super-properties': buildSuperProperties(p),
    'x-discord-locale': p.locale || 'en-US',
    'x-discord-timezone': p.timezone || 'UTC',
    ...secChHeaders,
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  };
  return headers;
}

class AccountSessionContextStore {
  constructor(options = {}) {
    const baseProfilePath =
      options.filePath ||
      (options.dataDir ? path.join(options.dataDir, 'discord-client-profiles.json') : DEFAULT_PROFILE_STORE_PATH);
    this.filePath =
      options.contextFilePath ||
      path.join(path.dirname(baseProfilePath), 'account-session-contexts.json');
    this.contexts = {};
    // Runtime only, never saved: the refresh of an account in progress, by account key.
    this.refreshing = new Map();
    // session_id of each account, in memory only: a new process opens a new Gateway session.
    this.sessionIds = new Map();
    this.stats = { cookieUpdates: 0 };
    this._dirty = false;
    this._writeQueued = false;
    this._writing = Promise.resolve();
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.contexts = {};
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.contexts && typeof parsed.contexts === 'object') {
        this.contexts = parsed.contexts;
      } else if (parsed && typeof parsed === 'object') {
        const { updatedAt, ...legacy } = parsed;
        this.contexts = legacy;
      }
      // Older versions saved session_id here; it is not used after a restart, so it is dropped.
      for (const ctx of Object.values(this.contexts)) {
        if (ctx && typeof ctx === 'object') delete ctx.sessionId;
      }
    } catch {
      this.contexts = {};
    }
  }

  /**
   * Memory first: the change is already in `this.contexts` when this returns. The
   * file is written a moment later, in the background, once for all the changes
   * made before that moment. No request waits for the disk.
   */
  _save() {
    this._dirty = true;
    if (this._writeQueued) return;
    this._writeQueued = true;
    setImmediate(() => {
      this._writeQueued = false;
      this._startWrite();
    });
  }

  _startWrite() {
    if (!this._dirty) return this._writing;
    this._dirty = false;
    // Serialized now, so the file holds the state of this moment even if memory changes later.
    const text = JSON.stringify({ updatedAt: new Date().toISOString(), contexts: this.contexts }, null, 2);
    this._writing = this._writing
      .then(() => writeTextPrivate(this.filePath, text))
      .catch(() => {
        // Ignore non-critical persistence errors; the next change writes the whole state again.
      });
    return this._writing;
  }

  /** Resolves when every change made so far is on disk. */
  async flush() {
    this._startWrite();
    await this._writing;
  }

  /** Writes the state at once. Only for shutdown, when no background write can run any more. */
  flushSync() {
    this._dirty = false;
    try {
      writePrivateJson(this.filePath, { updatedAt: new Date().toISOString(), contexts: this.contexts });
    } catch {
      // Ignore non-critical persistence errors
    }
  }

  /**
   * Starts `work` for this account, unless a refresh of it is already running: then
   * that one's promise is returned. The promise is removed as soon as it settles.
   */
  beginRefresh(accountKey, work) {
    const key = accountStoreKey(accountKey);
    const running = this.refreshing.get(key);
    if (running) return running;
    const promise = (async () => {
      try {
        return await work();
      } finally {
        this.refreshing.delete(key);
      }
    })();
    this.refreshing.set(key, promise);
    return promise;
  }

  /** Resolves once the refresh of this account in progress, if any, has ended. Never rejects. */
  waitForRefresh(accountKey) {
    const running = this.refreshing.get(accountStoreKey(accountKey));
    return running ? running.then(() => undefined, () => undefined) : Promise.resolve();
  }

  /**
   * Sets the account's session_id in memory. `null` clears it, as the library does when
   * Discord ends the Gateway session. It is never written to the file.
   */
  setSessionId(accountKey, sessionId) {
    const k = accountStoreKey(accountKey);
    const next = sessionId ? String(sessionId).trim() : '';
    if ((this.sessionIds.get(k) || '') === next) return;
    if (next) this.sessionIds.set(k, next); else this.sessionIds.delete(k);
    const ctx = this.getOrCreateContext(accountKey);
    ctx.revision = (ctx.revision || 0) + 1;
    ctx.updatedAt = new Date().toISOString();
    this._save();
  }

  /**
   * Stores the cookies whose values are new or changed. Returns the names that changed:
   * an answer that repeats the same cookies changes nothing, writes nothing.
   */
  applyCookies(accountKey, found) {
    const current = this.getOrCreateContext(accountKey).cookies || {};
    const changedNames = Object.keys(found).filter((name) => current[name] !== found[name]);
    if (changedNames.length === 0) return [];
    this.updateContext(accountKey, { cookies: Object.fromEntries(changedNames.map((name) => [name, found[name]])) });
    this.stats.cookieUpdates += 1;
    return changedNames;
  }

  /** The values a request of this account sends now, read from memory. `revision` rises with every change of cookies or session_id. */
  liveState(accountKey) {
    const ctx = this.contexts[accountStoreKey(accountKey)];
    return {
      cookieHeader: cookieHeaderOf(ctx),
      sessionId: this.sessionIds.get(accountStoreKey(accountKey)) || null,
      revision: ctx?.revision || 0,
    };
  }

  /**
   * Moves the session of the old name to the new one. The session belongs to the
   * device it was made on, so it moves only when the new name has no device of its
   * own (`moveIfTargetFree`) and no session yet. Otherwise the new name keeps its
   * own session and the old one is dropped.
   */
  migrate(oldAccountKey, newAccountKey, { moveIfTargetFree = true } = {}) {
    const fromKey = normalizeAccountKey(oldAccountKey);
    const toKey = normalizeAccountKey(newAccountKey);
    if (!fromKey || !toKey || fromKey === toKey) return null;

    const oldCtx = this.contexts[fromKey];
    if (!oldCtx) return null;

    const targetCtx = this.contexts[toKey];
    if (targetCtx || !moveIfTargetFree) {
      delete this.contexts[fromKey];
      this.sessionIds.delete(fromKey);
      this._save();
      return targetCtx || null;
    }

    const existingNewCtx = {};
    const rawNewLabel = String(newAccountKey || '').trim();
    const isHashedLabel = /^[a-f0-9]{16}$/i.test(rawNewLabel);
    const accountLabel = (
      !isHashedLabel && rawNewLabel
        ? rawNewLabel
        : (existingNewCtx.accountLabel || oldCtx.accountLabel || toKey)
    ).slice(0, 64);
    const mergedCtx = {
      ...existingNewCtx,
      ...oldCtx,
      keyHash: toKey,
      accountLabel,
      cookies: {
        __dcfduid: oldCtx.cookies?.__dcfduid || existingNewCtx.cookies?.__dcfduid || null,
        __sdcfduid: oldCtx.cookies?.__sdcfduid || existingNewCtx.cookies?.__sdcfduid || null,
        extra: {
          ...(existingNewCtx.cookies?.extra || {}),
          ...(oldCtx.cookies?.extra || {}),
        },
        rawHeader: oldCtx.cookies?.rawHeader || existingNewCtx.cookies?.rawHeader || '',
      },
      contextProperties: {
        ...(existingNewCtx.contextProperties || {}),
        ...(oldCtx.contextProperties || {}),
      },
      proxyContext: {
        ...(existingNewCtx.proxyContext || {}),
        ...(oldCtx.proxyContext || {}),
      },
      migratedFrom: fromKey,
      migratedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.contexts[toKey] = mergedCtx;
    delete this.contexts[fromKey];
    const movedSession = this.sessionIds.get(fromKey);
    this.sessionIds.delete(fromKey);
    if (movedSession && !this.sessionIds.has(toKey)) this.sessionIds.set(toKey, movedSession);
    this._save();
    return mergedCtx;
  }

  getOrCreateContext(accountKey, profile = null, seed = {}) {
    const k = accountStoreKey(accountKey);
    if (seed.sessionId) this.sessionIds.set(k, String(seed.sessionId).trim());
    const nowIso = new Date().toISOString();
    if (this.contexts[k] && !this.contexts[k].contextProperties) this.contexts[k].contextProperties = {};
    if (!this.contexts[k]) {
      this.contexts[k] = {
        keyHash: k,
        accountLabel: String(accountKey || DEFAULT_ACCOUNT_KEY).slice(0, 64),
        profileId: profile?.profileId || null,
        cookies: {
          __dcfduid: seed.cookies?.__dcfduid || null,
          __sdcfduid: seed.cookies?.__sdcfduid || null,
          extra: seed.cookies?.extra && typeof seed.cookies.extra === 'object' ? { ...seed.cookies.extra } : {},
          rawHeader: seed.cookies?.rawHeader || '',
        },
        contextProperties: {
          location: seed.contextProperties?.location || 'Join Guild',
          locale: profile?.locale || seed.contextProperties?.locale || 'en-US',
          timezone: profile?.timezone || seed.contextProperties?.timezone || 'UTC',
          source: seed.contextProperties?.source || 'invite',
          ...(seed.contextProperties && typeof seed.contextProperties === 'object' ? seed.contextProperties : {}),
        },
        proxyContext: {
          enabled: Boolean(seed.proxyContext?.enabled),
          label: seed.proxyContext?.label || '',
          region: seed.proxyContext?.region || '',
          ipHint: seed.proxyContext?.ipHint || '',
          endpointHost: seed.proxyContext?.endpointHost || '',
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this._save();
    } else {
      const ctx = this.contexts[k];
      let changed = false;
      if (profile?.profileId && !ctx.profileId) { ctx.profileId = profile.profileId; changed = true; }
      if (profile?.locale && ctx.contextProperties.locale !== profile.locale) { ctx.contextProperties.locale = profile.locale; changed = true; }
      if (profile?.timezone && ctx.contextProperties.timezone !== profile.timezone) { ctx.contextProperties.timezone = profile.timezone; changed = true; }
      // A read that changes nothing writes nothing.
      if (changed) { ctx.updatedAt = nowIso; this._save(); }
    }
    return this.contexts[k];
  }

  updateContext(accountKey, patch = {}, profile = null) {
    const ctx = this.getOrCreateContext(accountKey, profile);
    const nowIso = new Date().toISOString();
    let changed = false;
    if (patch.sessionId !== undefined) this.setSessionId(accountKey, patch.sessionId);
    if (patch.cookies && typeof patch.cookies === 'object') {
      const beforeCookies = cookieHeaderOf(ctx);
      ctx.cookies = {
        __dcfduid: patch.cookies.__dcfduid !== undefined ? patch.cookies.__dcfduid : ctx.cookies.__dcfduid,
        __sdcfduid: patch.cookies.__sdcfduid !== undefined ? patch.cookies.__sdcfduid : ctx.cookies.__sdcfduid,
        extra: {
          ...(ctx.cookies.extra || {}),
          ...(patch.cookies.extra && typeof patch.cookies.extra === 'object' ? patch.cookies.extra : {}),
        },
        rawHeader: patch.cookies.rawHeader !== undefined ? String(patch.cookies.rawHeader) : (ctx.cookies.rawHeader || ''),
      };
      if (cookieHeaderOf(ctx) !== beforeCookies) {
        ctx.revision = (ctx.revision || 0) + 1;
        changed = true;
      }
    }
    if (patch.contextProperties && typeof patch.contextProperties === 'object') {
      ctx.contextProperties = {
        ...(ctx.contextProperties || {}),
        ...patch.contextProperties,
      };
      changed = true;
    }
    if (patch.proxyContext && typeof patch.proxyContext === 'object') {
      ctx.proxyContext = {
        ...(ctx.proxyContext || {}),
        ...patch.proxyContext,
        enabled:
          patch.proxyContext.enabled !== undefined
            ? Boolean(patch.proxyContext.enabled)
            : Boolean(patch.proxyContext.label || patch.proxyContext.endpointHost || patch.proxyContext.ipHint || ctx.proxyContext?.enabled),
      };
      changed = true;
    }
    if (profile?.profileId && !ctx.profileId) {
      ctx.profileId = profile.profileId;
      changed = true;
    }
    if (changed) {
      ctx.updatedAt = nowIso;
      this._save();
    }
    return ctx;
  }

  getSummary(accountKey, profile = null) {
    const ctx = this.getOrCreateContext(accountKey, profile);
    const hasCookies = Boolean(
      ctx.cookies?.rawHeader ||
      ctx.cookies?.__dcfduid ||
      ctx.cookies?.__sdcfduid ||
      (ctx.cookies?.extra && Object.keys(ctx.cookies.extra).length > 0)
    );
    return {
      profileId: ctx.profileId || profile?.profileId || null,
      sessionId: this.sessionIds.get(accountStoreKey(accountKey)) || null,
      hasCookies,
      cookieKeys: [
        ...(ctx.cookies?.__dcfduid ? ['__dcfduid'] : []),
        ...(ctx.cookies?.__sdcfduid ? ['__sdcfduid'] : []),
        ...Object.keys(ctx.cookies?.extra || {}),
      ],
      contextProperties: { ...(ctx.contextProperties || {}) },
      proxyContext: {
        enabled: Boolean(ctx.proxyContext?.enabled),
        label: ctx.proxyContext?.label || '',
        region: ctx.proxyContext?.region || '',
        ipHint: ctx.proxyContext?.ipHint || '',
        endpointHost: ctx.proxyContext?.endpointHost || '',
      },
      createdAt: ctx.createdAt,
      updatedAt: ctx.updatedAt,
    };
  }
}

class ClientProfileStore {
  constructor(options = {}) {
    this.filePath =
      options.filePath ||
      (options.dataDir ? path.join(options.dataDir, 'discord-client-profiles.json') : DEFAULT_PROFILE_STORE_PATH);
    this.contextFilePath = options.contextFilePath || null;
    this.catalog =
      Array.isArray(options.catalog) && options.catalog.length > 0
        ? options.catalog
        : PROFILE_CATALOG;
    this.catalogRevision = Number.isFinite(options.catalogRevision) ? options.catalogRevision : CATALOG_REVISION;
    // null means the values were not checked in full against Discord's live client.
    this.catalogReviewedAt = options.catalogReviewedAt || null;
    this.profiles = {};
    this._load();
  }

  /** Whether the catalog values are known to be current, and how old the last check is. */
  catalogStatus(now = Date.now()) {
    const reviewed = this.catalogReviewedAt ? Date.parse(this.catalogReviewedAt) : NaN;
    const ageDays = Number.isFinite(reviewed) ? Math.floor((now - reviewed) / 86400000) : null;
    return {
      revision: this.catalogRevision,
      reviewedAt: this.catalogReviewedAt,
      ageDays,
      unverified: ageDays === null,
    };
  }

  /** Devices made from an older catalog revision, by key hash (their version fields are not yet refreshed). */
  devicesFromOlderCatalog() {
    return Object.entries(this.profiles)
      .filter(([, record]) => Number(record?.catalogRevision || 0) < this.catalogRevision)
      .map(([keyHash]) => keyHash);
  }

  /** Copies the version fields of the catalog entry onto a device. Identity fields stay as they are. */
  _refreshDeviceVersions(record, accountKey) {
    const entry = this.catalog.find((item) => item.id === record.profileId);
    if (!entry) return false;
    const fresh = this._pickCatalogEntry(String(accountKey || '').trim() || DEFAULT_ACCOUNT_KEY, record.profileId);
    for (const field of ['browser', 'browserVersion', 'browserUserAgent', 'clientVersion', 'clientBuildNumber']) {
      if (fresh[field] !== undefined) record[field] = fresh[field];
    }
    if (entry.clientVersion === undefined) delete record.clientVersion;
    return true;
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.profiles = {};
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
        this.profiles = parsed.profiles;
      } else if (parsed && typeof parsed === 'object') {
        const { updatedAt, ...legacy } = parsed;
        this.profiles = legacy;
      }
    } catch {
      this.profiles = {};
    }
  }

  _save() {
    try {
      writePrivateJson(this.filePath, { updatedAt: new Date().toISOString(), profiles: this.profiles });
    } catch {
      // تجاهل أخطاء الكتابة غير الحرجة حتى لا تتعطل الجلسة
    }
  }

  _pickCatalogEntry(accountKey, profileId) {
    const digest = hashKey(accountKey);
    const selectableCatalog = this.catalog.filter((entry) => entry.selectable !== false);
    const pool = selectableCatalog.length > 0 ? selectableCatalog : this.catalog;
    const base =
      this.catalog.find((entry) => entry.id === profileId) ||
      pool[parseInt(digest.slice(0, 8), 16) % pool.length];
    const { selectable: _selectable, ...picked } = base;
    // رقم البناء يُؤخذ من الكتالوج كما هو، دون إزاحة لكل حساب
    picked.clientBuildNumber = Number(picked.clientBuildNumber) || 348920;
    return picked;
  }

  _normalizeStoredProfile(profile) {
    if (!profile || typeof profile !== 'object') return profile;
    if (String(profile.browser || '').toLowerCase() === 'discord client') {
      const ua = String(profile.browserUserAgent || '');
      const electronVer = ua.match(/Electron\/([\d.]+)/i)?.[1];
      const discordVer = ua.match(/discord\/([\d.]+)/i)?.[1];
      if (!profile.clientVersion && (discordVer || profile.browserVersion)) {
        profile.clientVersion = discordVer || profile.browserVersion;
      }
      if (electronVer && profile.browserVersion === profile.clientVersion) {
        profile.browserVersion = electronVer;
      }
      if (profile.os === 'Windows' && profile.osVersion === '10') {
        profile.osVersion = '10.0.19045';
      }
      if (!profile.osArch) profile.osArch = 'x64';
      if (!profile.appArch) profile.appArch = 'x64';
      if (!profile.osSdkVersion && profile.os === 'Windows') profile.osSdkVersion = '19045';
      if (profile.hasClientMods === undefined) profile.hasClientMods = false;
    }
    return profile;
  }

  getOrCreateProfile(accountKey, hints = {}) {
    const keyHash = accountStoreKey(accountKey);
    const now = new Date().toISOString();
    if (!this.profiles[keyHash]) {
      // The values of a catalog entry describe one device, so an account gets all of them.
      const { id, ...device } = this._pickCatalogEntry(String(accountKey || '').trim() || DEFAULT_ACCOUNT_KEY, hints.profileId);
      this.profiles[keyHash] = {
        keyHash,
        profileId: id,
        ...device,
        catalogRevision: this.catalogRevision,
        createdAt: now,
        lastUsedAt: now,
      };
    } else {
      const record = this.profiles[keyHash];
      this._normalizeStoredProfile(record);
      if (Number(record.catalogRevision || 0) < this.catalogRevision) {
        if (this._refreshDeviceVersions(record, accountKey)) {
          record.catalogRevision = this.catalogRevision;
        }
      }
      record.lastUsedAt = now;
    }
    this._save();
    return this.profiles[keyHash];
  }

  _ensureContextStore() {
    if (!this._contextStore) {
      this._contextStore = new AccountSessionContextStore({
        filePath: this.filePath,
        ...(this.contextFilePath ? { contextFilePath: this.contextFilePath } : {}),
      });
    }
    return this._contextStore;
  }

  getAccountContextSummary(accountKey, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    return this._ensureContextStore().getSummary(accountKey, profile);
  }

  /** Runs `work` for this account, or joins the refresh already running for it. See AccountSessionContextStore.beginRefresh. */
  beginAccountRefresh(accountKey, work) {
    return this._ensureContextStore().beginRefresh(accountKey, work);
  }

  /** Waits for the refresh of this account in progress, so that the values read after it are the new ones. */
  waitForAccountRefresh(accountKey) {
    return this._ensureContextStore().waitForRefresh(accountKey);
  }

  /** The Cookie header and session_id this account sends now, with the revision they have. */
  liveAccountState(accountKey) {
    return this._ensureContextStore().liveState(accountKey);
  }

  flushAccountContexts() {
    return this._ensureContextStore().flush();
  }

  flushAccountContextsSync() {
    this._ensureContextStore().flushSync();
  }

  setAccountSessionId(accountKey, sessionId) {
    return this._ensureContextStore().setSessionId(accountKey, sessionId);
  }

  /** Keeps the Discord cookies that this answer sets, as a browser keeps them. Returns the names that changed. */
  captureResponseCookies(accountKey, response) {
    const found = cookiesFromResponse(response);
    if (Object.keys(found).length === 0) return [];
    return this._ensureContextStore().applyCookies(accountKey, found);
  }

  cookieUpdateCount() {
    return this._ensureContextStore().stats.cookieUpdates;
  }

  updateAccountSessionId(accountKey, sessionId, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    return this._ensureContextStore().updateContext(accountKey, { sessionId }, profile);
  }

  updateAccountCookies(accountKey, cookiesPatch = {}, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    return this._ensureContextStore().updateContext(accountKey, { cookies: cookiesPatch }, profile);
  }

  updateAccountProxyContext(accountKey, proxyPatch = {}, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    return this._ensureContextStore().updateContext(accountKey, { proxyContext: proxyPatch }, profile);
  }

  updateAccountContextProperties(accountKey, propsPatch = {}, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    return this._ensureContextStore().updateContext(accountKey, { contextProperties: propsPatch }, profile);
  }

  makeClientOptions(accountKey, baseOptions = {}, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    const sessionCtx = this._ensureContextStore().getOrCreateContext(accountKey, profile, hints);
    const cookieHeader = cookieHeaderOf(sessionCtx);

    const superProperties = {
      ...buildSuperPropertiesObject(profile),
      ...(baseOptions.ws && baseOptions.ws.properties ? baseOptions.ws.properties : {}),
    };

    const mergedHeaders = buildHeadersForProfile(
      profile,
      {
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(baseOptions.http && baseOptions.http.headers ? baseOptions.http.headers : {}),
        ...(baseOptions.headers || {}),
      },
      { includeUndefinedClear: true }
    );

    return {
      ...baseOptions,
      headers: mergedHeaders,
      http: {
        ...(baseOptions.http || {}),
        headers: mergedHeaders,
      },
      ws: {
        ...(baseOptions.ws || {}),
        properties: superProperties,
        headers: {
          ...(baseOptions.ws && baseOptions.ws.headers ? baseOptions.ws.headers : {}),
          'User-Agent': profile.browserUserAgent,
          'Accept-Language': buildAcceptLanguage(profile.locale || 'en-US'),
          Origin: 'https://discord.com',
        },
      },
      __humanProfile: profile,
      __sessionContext: sessionCtx,
    };
  }

  /** Deletes what is stored about an account, so that the next one with its name does not inherit it. */
  forget(accountKey) {
    const key = accountStoreKey(accountKey);
    const contextStore = this._ensureContextStore();
    if (this.profiles[key]) { delete this.profiles[key]; this._save(); }
    contextStore.sessionIds.delete(key);
    if (contextStore.contexts[key]) { delete contextStore.contexts[key]; contextStore._save(); }
  }

  migrateAccountName(oldAccountKey, newAccountKey) {
    const fromKey = normalizeAccountKey(oldAccountKey);
    const toKey = normalizeAccountKey(newAccountKey);
    if (!fromKey || !toKey || fromKey === toKey) return false;

    let changed = false;
    // A device that the new name already has stays with it, and so does its session.
    const targetHasDevice = Boolean(this.profiles && Object.prototype.hasOwnProperty.call(this.profiles, toKey));
    if (this.profiles && Object.prototype.hasOwnProperty.call(this.profiles, fromKey)) {
      if (!targetHasDevice) {
        const nextLabel = String(newAccountKey || '').trim();
        const isHashedLabel = /^[a-f0-9]{16}$/i.test(nextLabel);
        this.profiles[toKey] = {
          ...this.profiles[fromKey],
          keyHash: toKey,
          accountKey: !isHashedLabel && nextLabel ? nextLabel : (this.profiles[fromKey].accountKey || toKey),
          updatedAt: new Date().toISOString(),
        };
      }
      delete this.profiles[fromKey];
      changed = true;
    }

    const ctxStore = this._ensureContextStore();
    if (ctxStore && typeof ctxStore.migrate === 'function') {
      const hadSourceSession = Boolean(ctxStore.contexts?.[fromKey]);
      ctxStore.migrate(oldAccountKey, newAccountKey, { moveIfTargetFree: !targetHasDevice });
      if (hadSourceSession) {
        changed = true;
      }
      const survivingProfile = this.profiles?.[toKey];
      const migratedCtx = ctxStore.contexts?.[toKey];
      if (survivingProfile && migratedCtx) {
        let ctxSynced = false;
        if (survivingProfile.profileId && migratedCtx.profileId !== survivingProfile.profileId) {
          migratedCtx.profileId = survivingProfile.profileId;
          ctxSynced = true;
        }
        if (migratedCtx.contextProperties && typeof migratedCtx.contextProperties === 'object') {
          if (survivingProfile.locale && migratedCtx.contextProperties.locale !== survivingProfile.locale) {
            migratedCtx.contextProperties.locale = survivingProfile.locale;
            ctxSynced = true;
          }
          if (survivingProfile.timezone && migratedCtx.contextProperties.timezone !== survivingProfile.timezone) {
            migratedCtx.contextProperties.timezone = survivingProfile.timezone;
            ctxSynced = true;
          }
        }
        if (ctxSynced && typeof ctxStore._save === 'function') {
          ctxStore._save();
        }
      }
    }

    if (changed) {
      this._save();
    }
    return changed;
  }
}

class StaggeredLoginQueue {
  constructor(options = {}) {
    this.minGapMs = Math.max(500, Number(options.minGapMs) || 3500);
    this.maxGapMs = Math.max(this.minGapMs, Number(options.maxGapMs) || 9500);
    this.maxConcurrent = Math.max(1, Number(options.maxConcurrent) || 2);
    this.activeCount = 0;
    this.lastStartTime = 0;
    this.queue = [];
    this.draining = false;
  }

  enqueue(taskFn, meta = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ taskFn, meta, resolve, reject });
      this._drain();
    });
  }

  async _drain() {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        if (this.activeCount >= this.maxConcurrent) {
          await sleep(250);
          continue;
        }

        const now = Date.now();
        const desiredGap = logNormalDelay(
          (this.minGapMs + this.maxGapMs) / 2,
          0.35,
          this.minGapMs,
          this.maxGapMs
        );
        const elapsed = now - this.lastStartTime;
        if (this.lastStartTime > 0 && elapsed < desiredGap) {
          await sleep(desiredGap - elapsed);
        }

        const item = this.queue.shift();
        if (!item) continue;

        this.activeCount += 1;
        this.lastStartTime = Date.now();

        Promise.resolve()
          .then(() => item.taskFn())
          .then(
            (res) => {
              this.activeCount = Math.max(0, this.activeCount - 1);
              item.resolve(res);
              this._drain();
            },
            (err) => {
              this.activeCount = Math.max(0, this.activeCount - 1);
              item.reject(err);
              this._drain();
            }
          );
      }
    } finally {
      this.draining = false;
    }
  }
}

// After this long without a step an account counts as rested.
const REST_MS = 15 * 60_000;
// The longest time a rhythm change may stay only in memory before it is written.
const RHYTHM_SAVE_MS = 5000;

class HumanBehaviorSimulator {
  constructor(options = {}) {
    this.profileStore = options.profileStore || new ClientProfileStore(options);
    const suppliedQueue = options.loginQueue;
    const isQueueInstance = suppliedQueue && typeof suppliedQueue.enqueue === 'function';
    const queueOptions =
      options.loginQueueOptions ||
      (suppliedQueue && typeof suppliedQueue === 'object' && !isQueueInstance ? suppliedQueue : {});
    this.loginQueue = isQueueInstance ? suppliedQueue : new StaggeredLoginQueue(queueOptions);
    this.accountStates = new Map();
  }

  _getAccountState(accountKey) {
    const key = accountStoreKey(accountKey);
    if (!this.accountStates.has(key)) {
      const digest = hashKey(accountKey);
      // إزاحة زمنية مستقلة لكل حساب ومنحنى نشاط يومي خاص به
      const phaseShiftHours = ((parseInt(digest.slice(0, 4), 16) % 100) / 100) * 3.0 - 1.5;
      const activityFactor = 0.78 + ((parseInt(digest.slice(4, 8), 16) % 45) / 100);
      // The session start and the last step are kept with the device, so a restart
      // does not make the account look freshly logged in and fully rested.
      const stored = this.profileStore.profiles?.[key]?.rhythm || null;
      const now = Date.now();
      this.accountStates.set(key, {
        phaseShiftHours,
        activityFactor,
        sessionStartedAt: Number(stored?.sessionStartedAt) || now,
        lastStepAt: Number(stored?.lastStepAt) || now,
      });
    }
    return this.accountStates.get(key);
  }

  /**
   * Keeps the rhythm of an account on its device record. The file is written at most
   * every RHYTHM_SAVE_MS, and a change that is not yet on disk is written by a timer
   * or by flushRhythm() when the process is asked to stop.
   */
  _persistRhythm(accountKey, state) {
    const key = accountStoreKey(accountKey);
    const record = this.profileStore.profiles?.[key];
    if (!record) return;
    record.rhythm = { sessionStartedAt: state.sessionStartedAt, lastStepAt: state.lastStepAt };
    this._rhythmDirty = true;
    const now = Date.now();
    const wait = RHYTHM_SAVE_MS - (now - (this._rhythmSavedAt || 0));
    if (wait <= 0) {
      this.flushRhythm();
      return;
    }
    if (!this._rhythmTimer) {
      this._rhythmTimer = setTimeout(() => {
        this._rhythmTimer = null;
        this.flushRhythm();
      }, wait);
      this._rhythmTimer.unref?.();
    }
  }

  /** Writes any rhythm change that has not reached the file yet. Safe to call at any time. */
  flushRhythm() {
    if (this._rhythmTimer) {
      clearTimeout(this._rhythmTimer);
      this._rhythmTimer = null;
    }
    if (!this._rhythmDirty) return false;
    this._rhythmDirty = false;
    this._rhythmSavedAt = Date.now();
    this.profileStore._save();
    return true;
  }

  /**
   * The time zone of the account's device. An account without a device gets the one
   * its device would get (from the catalog, by name), never the server clock.
   */
  _timeZoneFor(accountKey) {
    const stored = this.profileStore.profiles?.[accountStoreKey(accountKey)]?.timezone;
    if (stored) return stored;
    try {
      return this.profileStore.getOrCreateProfile(accountKey).timezone || null;
    } catch {
      return null;
    }
  }

  renameAccount(oldAccountKey, newAccountKey) {
    const oldKey = accountStoreKey(oldAccountKey);
    const newKey = accountStoreKey(newAccountKey);
    if (!oldKey || !newKey || oldKey === newKey) return;
    const state = this.accountStates.get(oldKey);
    this.forgetAccount(oldAccountKey);
    const targetHasProfile = Boolean(
      this.profileStore?.profiles &&
      Object.prototype.hasOwnProperty.call(this.profileStore.profiles, newKey)
    );
    // An account that already has the new name (in memory or on disk) keeps its own rhythm.
    if (state && !this.accountStates.has(newKey) && !targetHasProfile) {
      this.accountStates.set(newKey, state);
    }
  }

  /** Each account keeps its own pace: the rhythm of its device time zone, not the server's clock. */
  getCircadianMultiplier(accountKey, date = new Date(), timeZone = this._timeZoneFor(accountKey)) {
    const state = this._getAccountState(accountKey);
    const rawHour = localHourIn(date, timeZone);
    const adjustedHour = (((rawHour + state.phaseShiftHours) % 24) + 24) % 24;

    // انخفاض طبيعي للوتيرة في ساعات الفجر المتأخرة، وذروة في المساء
    let timeFactor = 1.0;
    if (adjustedHour >= 2 && adjustedHour < 7) {
      timeFactor = 1.55; // فواصل أطول / هدوء نسبي أثناء ساعات النوم المتوقعة
    } else if (adjustedHour >= 7 && adjustedHour < 12) {
      timeFactor = 1.15;
    } else if (adjustedHour >= 12 && adjustedHour < 17) {
      timeFactor = 0.98;
    } else {
      timeFactor = 0.88; // نشاط أسرع نسبيًا في المساء
    }

    return clamp(timeFactor / state.activityFactor, 0.65, 2.2);
  }

  forgetAccount(accountKey) {
    this.accountStates.delete(accountStoreKey(accountKey));
  }

  getSessionFatigueMultiplier(accountKey) {
    const minutesActive = (Date.now() - this._getAccountState(accountKey).sessionStartedAt) / 60000;
    if (minutesActive <= 30) return 1.0;
    const extra = Math.min(0.45, ((minutesActive - 30) / 120) * 0.45);
    return Number((1 + extra).toFixed(2));
  }

  /**
   * The pause before a step. `fallbackMs` is the typical length of this step and
   * is used as the base whenever the caller gives one; the kind only sets the
   * spread and the limits.
   */
  stepDelayMs(accountKey, kind, fallbackMs) {
    const state = this._getAccountState(accountKey);
    const now = Date.now();
    if (now - state.lastStepAt > REST_MS) state.sessionStartedAt = now;
    state.lastStepAt = now;
    this._persistRhythm(accountKey, state);
    const circ = this.getCircadianMultiplier(accountKey);
    const fatigue = this.getSessionFatigueMultiplier(accountKey);
    const presets = {
      offStep: { base: 550, sigma: 0.3, min: 250, max: 1400 },
      onStep: { base: 850, sigma: 0.32, min: 350, max: 2200 },
      rotStep: { base: 1400, sigma: 0.35, min: 650, max: 4500 },
    };
    const cfg = presets[kind] || { base: 900, sigma: 0.3, min: 200, max: 5000 };
    const given = Number(fallbackMs);
    const base = Number.isFinite(given) && given > 0 ? given : cfg.base;
    return logNormalDelay(base * circ * fatigue, cfg.sigma, cfg.min, cfg.max);
  }

  /** The caller names the account, so that this pause and all later ones follow the same pace. */
  async pauseAfterReady(accountKey) {
    await sleep(this.stepDelayMs(accountKey, 'onStep'));
  }
}

function createHumanBehaviorSuite(options = {}) {
  const profileStore = new ClientProfileStore(options);
  const suppliedQueue = options.loginQueue;
  const isQueueInstance = suppliedQueue && typeof suppliedQueue.enqueue === 'function';
  const loginQueueOptions =
    options.loginQueueOptions ||
    (suppliedQueue && typeof suppliedQueue === 'object' && !isQueueInstance ? suppliedQueue : {});
  const loginQueue = isQueueInstance ? suppliedQueue : new StaggeredLoginQueue(loginQueueOptions);
  const simulator = new HumanBehaviorSimulator({ ...options, profileStore, loginQueue });

  return {
    profileStore,
    profiles: profileStore,
    contextStore: profileStore._ensureContextStore(),
    loginQueue,
    simulator,
    behavior: simulator,
    /** Everything kept about an account follows it to its new name... */
    renameAccount(oldName, newName) {
      simulator.renameAccount(oldName, newName);
      return profileStore.migrateAccountName(oldName, newName);
    },
    /** ...and goes when the account is removed. */
    forgetAccount(name) {
      simulator.forgetAccount(name);
      profileStore.forget(name);
    },
    /** Writes the rhythm changes that are still in memory (call before the process stops). */
    flushRhythm() {
      return simulator.flushRhythm();
    },
    PROFILE_CATALOG,
    sleep,
    clamp,
    normalizeAccountKey,
    logNormalDelay,
    buildSuperPropertiesObject,
    buildSuperProperties,
    buildHeadersForProfile,
    buildSecChUaHeaders,
    buildAcceptLanguage,
    cookiesFromResponse,
    buildPageHeadersForProfile,
    fetchDiscordWebCookies,
    isReservedAccountName,
  };
}

module.exports = {
  DEFAULT_PROFILE_STORE_PATH,
  PROFILE_CATALOG,
  CATALOG_REVISION,
  RHYTHM_SAVE_MS,
  ClientProfileStore,
  AccountSessionContextStore,
  StaggeredLoginQueue,
  HumanBehaviorSimulator,
  createHumanBehaviorSuite,
  sleep,
  clamp,
  normalizeAccountKey,
  logNormalDelay,
  buildSuperPropertiesObject,
  buildSuperProperties,
  buildHeadersForProfile,
  buildSecChUaHeaders,
  buildAcceptLanguage,
  cookiesFromResponse,
  buildPageHeadersForProfile,
  fetchDiscordWebCookies,
  isReservedAccountName,
  loadCatalogOverride,
};
