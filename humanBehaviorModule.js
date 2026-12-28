'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PROFILE_STORE_PATH = path.join(__dirname, 'discord-client-profiles.json');

const PROFILE_CATALOG = [
  {
    id: 'win11-chrome-131',
    os: 'Windows',
    osVersion: '10',
    browser: 'Chrome',
    browserVersion: '131.0.0.0',
    browserUserAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    clientBuildNumber: 348920,
    locale: 'en-US',
    timezone: 'America/New_York',
    releaseChannel: 'stable',
    platform: 'Desktop',
    device: '',
  },
  {
    id: 'win11-edge-131',
    os: 'Windows',
    osVersion: '10',
    browser: 'Edge',
    browserVersion: '131.0.0.0',
    browserUserAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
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
    browserVersion: '131.0.0.0',
    browserUserAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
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
    osVersion: 'x86_64',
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
  if (/^[a-f0-9]{16}$/i.test(raw)) return raw.toLowerCase();
  return hashKey(raw).slice(0, 16);
}

function uniformJitterDelay(baseMs, jitterRatio = 0.25, minMs = 150, maxMs = 600000) {
  const base = Math.max(0, Number(baseMs) || 0);
  const ratio = clamp(Number(jitterRatio) || 0, 0, 0.9);
  const spread = base * ratio;
  const delta = (Math.random() * 2 - 1) * spread;
  return Math.round(clamp(base + delta, minMs, maxMs));
}

function normalJitterDelay(baseMs, stdRatio = 0.22, minMs = 150, maxMs = 600000) {
  const base = Math.max(0, Number(baseMs) || 0);
  const ratio = clamp(Number(stdRatio) || 0, 0.01, 0.8);
  let u1 = Math.random();
  let u2 = Math.random();
  if (u1 <= 1e-12) u1 = 1e-12;
  const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  const value = base * (1 + z0 * ratio);
  return Math.round(clamp(value, minMs, maxMs));
}

/**
 * توزيع لوغاريتمي طبيعي (Log-Normal) لمحاكاة التباطؤ البشري الطبيعي وتجنب القيم السالبة أو الثابتة
 */
function logNormalDelay(baseMs, sigma = 0.35, minMs = 200, maxMs = 900000) {
  const base = Math.max(50, Number(baseMs) || 50);
  const s = clamp(Number(sigma) || 0.3, 0.05, 1.2);
  let u1 = Math.random();
  let u2 = Math.random();
  if (u1 <= 1e-12) u1 = 1e-12;
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  const mu = Math.log(base) - 0.5 * s * s;
  const value = Math.exp(mu + s * z);
  return Math.round(clamp(value, minMs, maxMs));
}

function exponentialBackoffDelay(attempt, options = {}) {
  const baseMs = Math.max(250, Number(options.baseMs) || 2500);
  const factor = Math.max(1.2, Number(options.factor) || 1.85);
  const maxMs = Math.max(baseMs, Number(options.maxMs) || 120000);
  const jitterRatio = clamp(Number(options.jitterRatio) || 0.3, 0, 0.8);
  const exp = Math.max(0, (Number(attempt) || 1) - 1);
  const raw = Math.min(maxMs, baseMs * Math.pow(factor, exp));
  return uniformJitterDelay(raw, jitterRatio, Math.min(250, baseMs), maxMs);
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
  const includeUndefinedClear = Boolean(options.includeUndefinedClear);
  const mobile = String(p.platform || '').toLowerCase() === 'mobile' ? '?1' : '?0';
  const platform = resolveSecChUaPlatform(p.os);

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

  // Firefox and Safari do not send Sec-CH-UA headers.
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

  _normalizeKey(accountKey) {
    return normalizeAccountKey(accountKey) || 'default-account';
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
        this.contexts = parsed;
      }
    } catch {
      this.contexts = {};
    }
  }

  _save() {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify({ updatedAt: new Date().toISOString(), contexts: this.contexts }, null, 2),
        'utf8'
      );
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      // Ignore non-critical persistence errors
    }
  }

  migrate(oldAccountKey, newAccountKey) {
    const fromKey = normalizeAccountKey(oldAccountKey);
    const toKey = normalizeAccountKey(newAccountKey);
    if (!fromKey || !toKey || fromKey === toKey) return null;

    const oldCtx = this.contexts[fromKey];
    if (!oldCtx) return null;

    const existingNewCtx = this.contexts[toKey] || {};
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
    const k = this._normalizeKey(accountKey);
    const nowIso = new Date().toISOString();
    if (!this.contexts[k]) {
      const generatedSessionId = seed.sessionId || crypto.randomUUID().replace(/-/g, '');
      this.contexts[k] = {
        keyHash: k,
        accountLabel: String(accountKey || 'default-account').slice(0, 64),
        profileId: profile?.profileId || null,
        sessionId: generatedSessionId,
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
        this.profiles = parsed;
      }
    } catch {
      this.profiles = {};
    }
  }

  _save() {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify({ updatedAt: new Date().toISOString(), profiles: this.profiles }, null, 2),
        'utf8'
      );
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      // تجاهل أخطاء الكتابة غير الحرجة حتى لا تتعطل الجلسة
    }
  }

  _pickCatalogEntry(accountKey, hints = {}) {
    const digest = hashKey(accountKey);
    let base = null;
    if (hints.profileId) {
      base = this.catalog.find((entry) => entry.id === hints.profileId) || null;
    }
    if (!base && (hints.browser || hints.os) && !hints.browserUserAgent) {
      const wantBrowser = hints.browser ? String(hints.browser).toLowerCase() : null;
      const wantOs = hints.os ? String(hints.os).toLowerCase() : null;
      base =
        this.catalog.find(
          (entry) =>
            (!wantBrowser || entry.browser.toLowerCase() === wantBrowser) &&
            (!wantOs || entry.os.toLowerCase() === wantOs)
        ) || null;
    }
    if (!base) {
      const num = parseInt(digest.slice(0, 8), 16);
      const idx = num % this.catalog.length;
      base = this.catalog[idx];
    }
    const picked = { ...base };
    // إزاحة بسيطة في رقم البناء لكل حساب لإضفاء تباين طفيف ومتسق
    const buildOffset = parseInt(digest.slice(8, 12), 16) % 250;
    picked.clientBuildNumber = (Number(picked.clientBuildNumber) || 348920) + buildOffset;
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
    const key = String(accountKey || '').trim() || 'default-account';
    const keyHash = normalizeAccountKey(key);

    if (!this.profiles[keyHash]) {
      const picked = this._pickCatalogEntry(key, hints);
      const hasCustomUa = Boolean(hints.browserUserAgent);
      this.profiles[keyHash] = {
        keyHash,
        profileId: picked.id,
        os: hasCustomUa ? (hints.os || picked.os) : picked.os,
        osVersion: hasCustomUa ? (hints.osVersion || picked.osVersion) : (hints.osVersion || picked.osVersion),
        ...(picked.osArch ? { osArch: picked.osArch } : {}),
        ...(picked.appArch ? { appArch: picked.appArch } : {}),
        ...(picked.osSdkVersion ? { osSdkVersion: picked.osSdkVersion } : {}),
        browser: hasCustomUa ? (hints.browser || picked.browser) : picked.browser,
        ...(picked.clientVersion ? { clientVersion: hints.clientVersion || picked.clientVersion } : {}),
        browserVersion: hasCustomUa ? (hints.browserVersion || picked.browserVersion) : picked.browserVersion,
        browserUserAgent: hints.browserUserAgent || picked.browserUserAgent,
        clientBuildNumber: hints.clientBuildNumber || picked.clientBuildNumber,
        ...(picked.hasClientMods !== undefined ? { hasClientMods: picked.hasClientMods } : {}),
        locale: hints.locale || picked.locale,
        timezone: hints.timezone || picked.timezone,
        releaseChannel: hints.releaseChannel || picked.releaseChannel,
        platform: hints.platform || picked.platform,
        device: hints.device ?? picked.device ?? '',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        loginCount: 0,
      };
      this._save();
    } else {
      this._normalizeStoredProfile(this.profiles[keyHash]);
      this.profiles[keyHash].lastUsedAt = new Date().toISOString();
      if (hints.timezone && !this.profiles[keyHash].timezone) {
        this.profiles[keyHash].timezone = hints.timezone;
      }
      if (hints.locale && !this.profiles[keyHash].locale) {
        this.profiles[keyHash].locale = hints.locale;
      }
      this._save();
    }

    return this.profiles[keyHash];
  }

  recordLoginAttempt(accountKey, success = true) {
    const profile = this.getOrCreateProfile(accountKey);
    profile.loginCount = (Number(profile.loginCount) || 0) + 1;
    profile.lastLoginAt = new Date().toISOString();
    profile.lastLoginSuccess = Boolean(success);
    this._save();
    return profile;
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

  getAccountSessionContext(accountKey, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    return this._ensureContextStore().getOrCreateContext(accountKey, profile, hints);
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
    const contextHeader = Buffer.from(JSON.stringify(sessionCtx.contextProperties || {}), 'utf8').toString('base64');

    const superProperties = {
      ...buildSuperPropertiesObject(profile),
      ...(baseOptions.ws && baseOptions.ws.properties ? baseOptions.ws.properties : {}),
    };

    const mergedHeaders = buildHeadersForProfile(
      profile,
      {
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(contextHeader ? { 'X-Context-Properties': contextHeader } : {}),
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
    const key = normalizeAccountKey(accountKey);
    const contextStore = this._ensureContextStore();
    if (this.profiles[key]) { delete this.profiles[key]; this._save(); }
    if (contextStore.contexts[key]) { delete contextStore.contexts[key]; contextStore._save(); }
  }

  migrateAccountName(oldAccountKey, newAccountKey) {
    const fromKey = normalizeAccountKey(oldAccountKey);
    const toKey = normalizeAccountKey(newAccountKey);
    if (!fromKey || !toKey || fromKey === toKey) return false;

    let changed = false;
    if (this.profiles && Object.prototype.hasOwnProperty.call(this.profiles, fromKey)) {
      if (!Object.prototype.hasOwnProperty.call(this.profiles, toKey)) {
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
      if (ctxStore.migrate(oldAccountKey, newAccountKey)) {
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

function isNonRetryableAuthError(err) {
  const msg = String((err && (err.message || err.code || err)) || '').toLowerCase();
  const status = Number((err && (err.status || err.statusCode || err.code)) || 0);
  if (status === 401 || status === 403) return true;
  const nonRetryablePatterns = [
    'invalid token',
    'unauthorized',
    'forbidden',
    'mfa',
    'captcha',
    'account disabled',
    'user banned',
    'token_invalid',
    'improper token',
  ];
  return nonRetryablePatterns.some((p) => msg.includes(p));
}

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
    const key = String(accountKey || 'default');
    if (!this.accountStates.has(key)) {
      const digest = hashKey(key);
      // إزاحة زمنية مستقلة لكل حساب ومنحنى نشاط يومي خاص به
      const phaseShiftHours = ((parseInt(digest.slice(0, 4), 16) % 100) / 100) * 3.0 - 1.5;
      const activityFactor = 0.78 + ((parseInt(digest.slice(4, 8), 16) % 45) / 100);
      this.accountStates.set(key, {
        phaseShiftHours,
        activityFactor,
        breakUntil: 0,
        lastActionAt: 0,
        recentActions: [],
        sessionStartedAt: Date.now(),
      });
    }
    return this.accountStates.get(key);
  }

  gaussianRandom(mean, stdDev, min = 0, max = Infinity) {
    const m = Number(mean) || 0;
    const sd = Math.max(0.001, Number(stdDev) || 1);
    let u1 = Math.random();
    let u2 = Math.random();
    if (u1 <= 1e-12) u1 = 1e-12;
    const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    return clamp(Math.round(m + z * sd), min, max);
  }

  getCircadianMultiplier(accountKey, date = new Date()) {
    const state = this._getAccountState(accountKey);
    const rawHour = date.getHours() + date.getMinutes() / 60;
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

  getSessionFatigueMultiplier(accountKey, sessionStartedAt = null) {
    const state = this._getAccountState(accountKey);
    const startTs = sessionStartedAt || state.sessionStartedAt || Date.now();
    const minutesActive = Math.max(0, (Date.now() - startTs) / 60000);
    if (minutesActive <= 30) return 1.0;
    const extra = Math.min(0.45, ((minutesActive - 30) / 120) * 0.45);
    return Number((1 + extra).toFixed(2));
  }

  recordAction(accountKey, timestamp = Date.now()) {
    const state = this._getAccountState(accountKey);
    const cutoff = timestamp - 60000;
    state.recentActions = (state.recentActions || []).filter((ts) => ts >= cutoff);
    state.recentActions.push(timestamp);
    state.lastActionAt = timestamp;
    return state.recentActions.length;
  }

  getBurstCooldownMs(accountKey, actionsInLastMinute = null) {
    const state = this._getAccountState(accountKey);
    const now = Date.now();
    const cutoff = now - 60000;
    state.recentActions = (state.recentActions || []).filter((ts) => ts >= cutoff);
    const count =
      typeof actionsInLastMinute === 'number'
        ? actionsInLastMinute
        : state.recentActions.length;

    if (count < 5) return 0;
    if (count < 10) return this.gaussianRandom(4500, 1200, 2500, 8500);
    return this.gaussianRandom(14000, 3500, 9000, 25000);
  }

  calculateReadingDelayMs(text = '', accountKey = 'default') {
    const len = String(text || '').trim().length;
    const baseRead = (len / 20) * 1000;
    const perception = this.gaussianRandom(900, 350, 400, 2200);
    const circ = this.getCircadianMultiplier(accountKey);
    const fatigue = this.getSessionFatigueMultiplier(accountKey);
    return clamp(Math.round((baseRead + perception) * circ * fatigue), 400, 20000);
  }

  calculateTypingDurationMs(text = '', accountKey = 'default') {
    const len = String(text || '').trim().length;
    if (len === 0) return 0;
    const perChar = this.gaussianRandom(72, 18, 42, 130);
    let total = len * perChar;
    const thinkingPauses = Math.floor(len / 45);
    for (let i = 0; i < thinkingPauses; i++) {
      total += this.gaussianRandom(650, 250, 250, 1500);
    }
    const circ = this.getCircadianMultiplier(accountKey);
    const fatigue = this.getSessionFatigueMultiplier(accountKey);
    return clamp(Math.round(total * circ * fatigue), 300, 15000);
  }

  async simulateHumanReply(accountKeyOrText, maybeTextOrOpts = {}, maybeOpts = {}) {
    let accountKey = 'default';
    let text = '';
    let opts = {};

    if (typeof accountKeyOrText === 'string' && typeof maybeTextOrOpts === 'string') {
      accountKey = accountKeyOrText || 'default';
      text = maybeTextOrOpts;
      opts = maybeOpts || {};
    } else {
      text = accountKeyOrText || '';
      opts = maybeTextOrOpts || {};
      accountKey = opts.accountKey || 'default';
    }

    const sleepFn = opts.sleepFn || sleep;
    const readMs = this.calculateReadingDelayMs(text, accountKey);
    await sleepFn(readMs);

    const typeMs = this.calculateTypingDurationMs(text, accountKey);
    if (typeof opts.onTypingStart === 'function') await opts.onTypingStart();
    await sleepFn(typeMs);
    if (typeof opts.onTypingStop === 'function') await opts.onTypingStop();

    this.recordAction(accountKey);
    return { readMs, typeMs, totalMs: readMs + typeMs };
  }

  nextIntervalMs(accountKey, baseIntervalMs, options = {}) {
    const minMs = Math.max(1000, Number(options.minMs) || 5000);
    const maxMs = Math.max(minMs, Number(options.maxMs) || 3600000);
    const sigma = clamp(Number(options.sigma) || 0.32, 0.08, 0.9);
    const circ = options.useCircadian === false ? 1 : this.getCircadianMultiplier(accountKey);
    const fatigue = options.useFatigue === false ? 1 : this.getSessionFatigueMultiplier(accountKey);
    const scaledBase = Math.max(minMs, (Number(baseIntervalMs) || minMs) * circ * fatigue);
    return logNormalDelay(scaledBase, sigma, minMs, maxMs);
  }

  /**
   * تحديد ما إذا كان الحساب في فترة راحة بشرية قصيرة (Micro-break)
   */
  shouldTakeMicroBreak(accountKey, probability = 0.08, minBreakMs = 25000, maxBreakMs = 140000) {
    const state = this._getAccountState(accountKey);
    const now = Date.now();
    if (state.breakUntil > now) {
      return { onBreak: true, remainingMs: state.breakUntil - now };
    }
    const circ = this.getCircadianMultiplier(accountKey);
    const effectiveProb = clamp(probability * (circ > 1.2 ? 1.4 : 0.85), 0, 0.45);
    if (Math.random() < effectiveProb) {
      const duration = logNormalDelay((minBreakMs + maxBreakMs) / 2, 0.4, minBreakMs, maxBreakMs);
      state.breakUntil = now + duration;
      return { onBreak: true, remainingMs: duration };
    }
    return { onBreak: false, remainingMs: 0 };
  }

  /**
   * زمن قراءة/تفكير بشري قبل ضغط زر أو إرسال رسالة
   */
  humanActionDelay(accountKey, kind = 'click') {
    const circ = this.getCircadianMultiplier(accountKey);
    const fatigue = this.getSessionFatigueMultiplier(accountKey);
    const cooldown = this.getBurstCooldownMs(accountKey);
    const presets = {
      read: { base: 1800, sigma: 0.4, min: 700, max: 7000 },
      click: { base: 1400, sigma: 0.35, min: 650, max: 5500 },
      type: { base: 2200, sigma: 0.38, min: 900, max: 8500 },
      voiceSwitch: { base: 1900, sigma: 0.35, min: 800, max: 6500 },
    };
    const cfg = presets[kind] || presets.click;
    return logNormalDelay(cfg.base * circ * fatigue, cfg.sigma, cfg.min, cfg.max) + cooldown;
  }

  stepDelayMs(accountKey, kind = 'voiceSwitch', fallbackMs = 900) {
    const circ = this.getCircadianMultiplier(accountKey);
    const fatigue = this.getSessionFatigueMultiplier(accountKey);
    const presets = {
      offStep: { base: 550, sigma: 0.3, min: 250, max: 1400 },
      onStep: { base: 850, sigma: 0.32, min: 350, max: 2200 },
      rotStep: { base: 1400, sigma: 0.35, min: 650, max: 4500 },
      voiceSwitch: { base: 1900, sigma: 0.35, min: 800, max: 6500 },
    };
    const cfg = presets[kind] || { base: fallbackMs, sigma: 0.3, min: 200, max: 5000 };
    return logNormalDelay(cfg.base * circ * fatigue, cfg.sigma, cfg.min, cfg.max);
  }

  async runWithRetry(accountKey, fn, options = {}) {
    const maxAttempts = Math.max(1, Number(options.maxAttempts) || 4);
    const retryOpts = {
      baseMs: options.baseMs || 2000,
      factor: options.factor || 1.8,
      maxMs: options.maxMs || 45000,
      jitterRatio: options.jitterRatio || 0.3,
    };

    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn(attempt);
      } catch (err) {
        lastError = err;
        if (isNonRetryableAuthError(err) || attempt >= maxAttempts) {
          throw err;
        }
        const waitMs = exponentialBackoffDelay(attempt, retryOpts);
        if (typeof options.onRetry === 'function') {
          options.onRetry({ attempt, maxAttempts, waitMs, error: err, accountKey });
        }
        await sleep(waitMs);
      }
    }
    throw lastError;
  }

  async pauseAfterReady(client, fallbackMs = 900) {
    const accountId =
      client?.user?.username ||
      client?.user?.globalName ||
      client?.user?.tag ||
      client?.user?.id ||
      'account';
    const waitMs = this.stepDelayMs(accountId, 'onStep', fallbackMs);
    await sleep(waitMs);
    return waitMs;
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
    PROFILE_CATALOG,
    sleep,
    clamp,
    normalizeAccountKey,
    uniformJitterDelay,
    normalJitterDelay,
    logNormalDelay,
    exponentialBackoffDelay,
    buildSuperPropertiesObject,
    buildSuperProperties,
    buildHeadersForProfile,
    buildSecChUaHeaders,
    buildAcceptLanguage,
    isNonRetryableAuthError,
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
  uniformJitterDelay,
  normalJitterDelay,
  logNormalDelay,
  exponentialBackoffDelay,
  buildSuperPropertiesObject,
  buildSuperProperties,
  buildHeadersForProfile,
  buildSecChUaHeaders,
  buildAcceptLanguage,
  isNonRetryableAuthError,
};
