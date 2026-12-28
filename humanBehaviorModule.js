'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PROFILE_STORE_PATH = path.join(__dirname, 'discord-client-profiles.json');

// The versions the simulated devices claim. They are written by hand, so they age:
// Discord and the browsers move on. Set these when the real builds change, without
// editing the catalog. CATALOG_VERSIONS_DATE is when they were last written; the
// server warns at startup once they are older than CATALOG_MAX_AGE_DAYS.
const CHROME_VERSION = process.env.SIM_CHROME_VERSION || '131.0.0.0';
const CHROME_MAJOR = CHROME_VERSION.split('.')[0];
const DISCORD_CLIENT_VERSION = process.env.SIM_DISCORD_CLIENT_VERSION || '1.0.9175';
const DISCORD_ELECTRON_VERSION = process.env.SIM_DISCORD_ELECTRON_VERSION || '33.2.0';
const DISCORD_CHROMIUM_VERSION = process.env.SIM_DISCORD_CHROMIUM_VERSION || '130.0.6723.137';
const CATALOG_VERSIONS_DATE = '2026-12-27';
const CATALOG_MAX_AGE_DAYS = 90;

// The catalog describes devices, not Discord's real network fingerprint. The TLS
// handshake (JA3/JA4) and the Gateway's own behaviour are those of Node, not of the
// browser or the Discord client, so only headers and properties are imitated.
const PROFILE_CATALOG = [
  {
    id: 'win10-chrome-131',
    os: 'Windows',
    osVersion: '10',
    browser: 'Chrome',
    browserVersion: CHROME_VERSION,
    browserUserAgent:
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
    clientBuildNumber: 348920,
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
    browserVersion: CHROME_VERSION,
    browserUserAgent:
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROME_MAJOR}.0.0.0`,
    clientBuildNumber: 348920,
    locale: 'en-GB',
    timezone: 'Europe/London',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'win10-discord-130',
    os: 'Windows',
    osVersion: '10.0.19045',
    osArch: 'x64',
    appArch: 'x64',
    osSdkVersion: '19045',
    browser: 'Discord Client',
    clientVersion: DISCORD_CLIENT_VERSION,
    browserVersion: DISCORD_ELECTRON_VERSION,
    browserUserAgent:
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/${DISCORD_CLIENT_VERSION} Chrome/${DISCORD_CHROMIUM_VERSION} Electron/${DISCORD_ELECTRON_VERSION} Safari/537.36`,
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
    browserVersion: CHROME_VERSION,
    browserUserAgent:
      `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
    clientBuildNumber: 348920,
    locale: 'en-US',
    timezone: 'America/Los_Angeles',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'macos-safari-18',
    os: 'Mac OS X',
    osVersion: '15.1.1',
    browser: 'Safari',
    browserVersion: '18.1.1',
    browserUserAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_1_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1.1 Safari/605.1.15',
    clientBuildNumber: 348920,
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
    browserVersion: '133.0',
    browserUserAgent:
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
    clientBuildNumber: 348920,
    locale: 'en-US',
    timezone: 'Europe/Berlin',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
];

/** Whole days since the hand-written versions were last set, relative to `now`. */
function catalogVersionAgeDays(now = Date.now()) {
  return Math.floor((now - Date.parse(`${CATALOG_VERSIONS_DATE}T00:00:00Z`)) / 86_400_000);
}

/** A message for the operator when the hand-written versions are old, otherwise null. */
function catalogVersionWarning(now = Date.now()) {
  const age = catalogVersionAgeDays(now);
  if (age <= CATALOG_MAX_AGE_DAYS) return null;
  return `Device versions were last set ${age} days ago (${CATALOG_VERSIONS_DATE}). Check the real Discord and Chrome builds and set SIM_CHROME_VERSION, SIM_DISCORD_CLIENT_VERSION, SIM_DISCORD_ELECTRON_VERSION and SIM_DISCORD_CHROMIUM_VERSION.`;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function hashKey(input) {
  return crypto.createHash('sha256').update(String(input || '')).digest('hex');
}

function normalizeAccountKey(accountKey) {
  const raw = String(accountKey || '').trim();
  if (!raw) return '';
  // A 16-character hex value is already a key (the server derives keys this way
  // before an account has its name). Kept as is: see the note in the summary.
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
    if (match && match[2]) found[match[1]] = match[2];
  }
  return found;
}

/**
 * Adds cookies that Discord has just set to a Cookie header ("a=1; b=2").
 * A cookie with the same name is replaced; the others are kept as they were.
 */
function mergeCookieHeader(header, fresh = {}) {
  const jar = new Map();
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    const name = part.slice(0, separator).trim();
    if (separator > 0 && name) jar.set(name, part.slice(separator + 1).trim());
  }
  for (const [name, value] of Object.entries(fresh || {})) {
    if (name && value) jar.set(name, String(value));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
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
    } catch {
      this.contexts = {};
    }
  }

  _save() {
    try {
      writePrivateJson(this.filePath, { updatedAt: new Date().toISOString(), contexts: this.contexts });
    } catch {
      // Ignore non-critical persistence errors
    }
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
    this._save();
    return mergedCtx;
  }

  getOrCreateContext(accountKey, profile = null, seed = {}) {
    const k = accountStoreKey(accountKey);
    const nowIso = new Date().toISOString();
    if (this.contexts[k] && !this.contexts[k].contextProperties) this.contexts[k].contextProperties = {};
    if (!this.contexts[k]) {
      this.contexts[k] = {
        keyHash: k,
        accountLabel: String(accountKey || DEFAULT_ACCOUNT_KEY).slice(0, 64),
        profileId: profile?.profileId || null,
        sessionId: seed.sessionId || null, // Discord assigns it when the account connects.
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
      if (profile?.profileId && !ctx.profileId) {
        ctx.profileId = profile.profileId;
      }
      if (profile?.locale) ctx.contextProperties.locale = profile.locale;
      if (profile?.timezone) ctx.contextProperties.timezone = profile.timezone;
      if (seed.sessionId) ctx.sessionId = String(seed.sessionId);
      ctx.updatedAt = nowIso;
      this._save();
    }
    return this.contexts[k];
  }

  updateContext(accountKey, patch = {}, profile = null) {
    const ctx = this.getOrCreateContext(accountKey, profile);
    const nowIso = new Date().toISOString();
    if (patch.sessionId !== undefined && patch.sessionId !== null && String(patch.sessionId).trim()) {
      ctx.sessionId = String(patch.sessionId).trim();
    }
    if (patch.cookies && typeof patch.cookies === 'object') {
      ctx.cookies = {
        __dcfduid: patch.cookies.__dcfduid !== undefined ? patch.cookies.__dcfduid : ctx.cookies.__dcfduid,
        __sdcfduid: patch.cookies.__sdcfduid !== undefined ? patch.cookies.__sdcfduid : ctx.cookies.__sdcfduid,
        extra: {
          ...(ctx.cookies.extra || {}),
          ...(patch.cookies.extra && typeof patch.cookies.extra === 'object' ? patch.cookies.extra : {}),
        },
        rawHeader: patch.cookies.rawHeader !== undefined ? String(patch.cookies.rawHeader) : (ctx.cookies.rawHeader || ''),
      };
    }
    if (patch.contextProperties && typeof patch.contextProperties === 'object') {
      ctx.contextProperties = {
        ...(ctx.contextProperties || {}),
        ...patch.contextProperties,
      };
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
    }
    if (profile?.profileId && !ctx.profileId) {
      ctx.profileId = profile.profileId;
    }
    ctx.updatedAt = nowIso;
    this._save();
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
      sessionId: ctx.sessionId,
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

/** The device an account gets from the catalog: the same for the same account, every time. */
function pickCatalogEntry(catalog, accountKey, profileId) {
  const digest = hashKey(accountKey);
  const base =
    catalog.find((entry) => entry.id === profileId) ||
    catalog[parseInt(digest.slice(0, 8), 16) % catalog.length];
  const picked = { ...base };
  // إزاحة بسيطة في رقم البناء لكل حساب لإضفاء تباين طفيف ومتسق
  const buildOffset = parseInt(digest.slice(8, 12), 16) % 250;
  picked.clientBuildNumber = (Number(picked.clientBuildNumber) || 348920) + buildOffset;
  return picked;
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
    this.profiles = {};
    this._load();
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
    return pickCatalogEntry(this.catalog, accountKey, profileId);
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

  /**
   * A saved device keeps its identity, but its versions follow the catalog: a browser
   * updates itself, so an old version number is the odd one out. A device whose
   * catalog entry no longer exists gets a current one, and keeps its rhythm.
   */
  _refreshStoredDevice(profile, accountKey) {
    const entry = this.catalog.find((item) => item.id === profile.profileId);
    if (!entry) {
      const { id, ...device } = this._pickCatalogEntry(String(accountKey || '').trim() || DEFAULT_ACCOUNT_KEY);
      const kept = { keyHash: profile.keyHash, createdAt: profile.createdAt, lastUsedAt: profile.lastUsedAt, rhythm: profile.rhythm };
      for (const name of Object.keys(profile)) delete profile[name];
      Object.assign(profile, kept, { profileId: id, ...device, deviceRefreshedAt: new Date().toISOString() });
      return true;
    }
    let changed = false;
    for (const field of ['browserVersion', 'browserUserAgent', 'clientVersion']) {
      if (entry[field] !== undefined && profile[field] !== entry[field]) {
        profile[field] = entry[field];
        changed = true;
      }
    }
    if (changed) profile.versionsSyncedAt = new Date().toISOString();
    return changed;
  }

  getOrCreateProfile(accountKey, hints = {}) {
    const keyHash = accountStoreKey(accountKey);
    const now = new Date().toISOString();
    if (!this.profiles[keyHash]) {
      // The values of a catalog entry describe one device, so an account gets all of them.
      const { id, ...device } = this._pickCatalogEntry(String(accountKey || '').trim() || DEFAULT_ACCOUNT_KEY, hints.profileId);
      this.profiles[keyHash] = { keyHash, profileId: id, ...device, createdAt: now, lastUsedAt: now };
    } else {
      this._normalizeStoredProfile(this.profiles[keyHash]);
      this._refreshStoredDevice(this.profiles[keyHash], accountKey);
      this.profiles[keyHash].lastUsedAt = now;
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
    const cookieParts = [];
    if (sessionCtx.cookies?.__dcfduid) cookieParts.push(`__dcfduid=${sessionCtx.cookies.__dcfduid}`);
    if (sessionCtx.cookies?.__sdcfduid) cookieParts.push(`__sdcfduid=${sessionCtx.cookies.__sdcfduid}`);
    if (sessionCtx.cookies?.extra && typeof sessionCtx.cookies.extra === 'object') {
      for (const [k, v] of Object.entries(sessionCtx.cookies.extra)) {
        if (k && v !== undefined && v !== null && String(v) !== '') {
          cookieParts.push(`${k}=${v}`);
        }
      }
    }
    const cookieHeader = cookieParts.length > 0 ? cookieParts.join('; ') : (sessionCtx.cookies?.rawHeader || '');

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
        savedAt: 0,
      });
    }
    return this.accountStates.get(key);
  }

  /** Writes the rhythm of an account at most every 30 seconds. */
  _persistRhythm(accountKey, state) {
    const key = accountStoreKey(accountKey);
    const record = this.profileStore.profiles?.[key];
    if (!record) return;
    const now = Date.now();
    if (now - state.savedAt < 30000) return;
    state.savedAt = now;
    record.rhythm = { sessionStartedAt: state.sessionStartedAt, lastStepAt: state.lastStepAt };
    this.profileStore._save();
  }

  /** Writes every account's rhythm now, so a clean shutdown loses none of the last 30 seconds. */
  flushRhythms() {
    let wrote = false;
    for (const [key, state] of this.accountStates) {
      const record = this.profileStore.profiles?.[key];
      if (!record) continue;
      state.savedAt = Date.now();
      record.rhythm = { sessionStartedAt: state.sessionStartedAt, lastStepAt: state.lastStepAt };
      wrote = true;
    }
    if (wrote) this.profileStore._save();
  }

  /**
   * The time zone of the account's simulated device. An account without a device yet
   * gets the zone its device would get, so it never follows the server's clock.
   */
  _timeZoneFor(accountKey) {
    const saved = this.profileStore.profiles?.[accountStoreKey(accountKey)]?.timezone;
    if (saved) return saved;
    return pickCatalogEntry(this.profileStore.catalog || PROFILE_CATALOG, String(accountKey || '').trim() || DEFAULT_ACCOUNT_KEY).timezone || null;
  }

  renameAccount(oldAccountKey, newAccountKey) {
    const state = this.accountStates.get(accountStoreKey(oldAccountKey));
    const newKey = accountStoreKey(newAccountKey);
    this.forgetAccount(oldAccountKey);
    // An account that already has the new name keeps its own.
    if (state && !this.accountStates.has(newKey)) this.accountStates.set(newKey, state);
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
    mergeCookieHeader,
    catalogVersionAgeDays,
    catalogVersionWarning,
  };
}

module.exports = {
  DEFAULT_PROFILE_STORE_PATH,
  PROFILE_CATALOG,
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
  mergeCookieHeader,
  catalogVersionAgeDays,
  catalogVersionWarning,
};
