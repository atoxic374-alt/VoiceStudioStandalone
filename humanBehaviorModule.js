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
    osVersion: '10',
    browser: 'Discord Client',
    browserVersion: '1.0.9175',
    browserUserAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9175 Chrome/130.0.6723.137 Electron/33.2.0 Safari/537.36',
    clientBuildNumber: 348920,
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

function buildSuperProperties(profile) {
  const p = profile || PROFILE_CATALOG[0];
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
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function buildHeadersForProfile(profile, extraHeaders = {}) {
  const p = profile || PROFILE_CATALOG[0];
  const headers = {
    'User-Agent': p.browserUserAgent,
    'Accept-Language': p.locale === 'ar' ? 'ar,en-US;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
    'X-Super-Properties': buildSuperProperties(p),
    'X-Discord-Locale': p.locale || 'en-US',
    'X-Discord-Timezone': p.timezone || 'UTC',
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  };
  return headers;
}

class ClientProfileStore {
  constructor(options = {}) {
    this.filePath = options.filePath || DEFAULT_PROFILE_STORE_PATH;
    this.catalog = Array.isArray(options.catalog) && options.catalog.length > 0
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

  _pickCatalogEntry(accountKey) {
    const digest = hashKey(accountKey);
    const num = parseInt(digest.slice(0, 8), 16);
    const idx = num % this.catalog.length;
    const base = { ...this.catalog[idx] };
    // إزاحة بسيطة في رقم البناء لكل حساب لإضفاء تباين طفيف ومتسق
    const buildOffset = (parseInt(digest.slice(8, 12), 16) % 250);
    base.clientBuildNumber = (Number(base.clientBuildNumber) || 348920) + buildOffset;
    return base;
  }

  getOrCreateProfile(accountKey, hints = {}) {
    const key = String(accountKey || '').trim() || 'default-account';
    const keyHash = hashKey(key).slice(0, 16);

    if (!this.profiles[keyHash]) {
      const picked = this._pickCatalogEntry(key);
      this.profiles[keyHash] = {
        keyHash,
        profileId: picked.id,
        os: hints.os || picked.os,
        osVersion: hints.osVersion || picked.osVersion,
        browser: hints.browser || picked.browser,
        browserVersion: hints.browserVersion || picked.browserVersion,
        browserUserAgent: hints.browserUserAgent || picked.browserUserAgent,
        clientBuildNumber: hints.clientBuildNumber || picked.clientBuildNumber,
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
      this.profiles[keyHash].lastUsedAt = new Date().toISOString();
      if (hints.timezone && !this.profiles[keyHash].timezone) {
        this.profiles[keyHash].timezone = hints.timezone;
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

  makeClientOptions(accountKey, baseOptions = {}, hints = {}) {
    const profile = this.getOrCreateProfile(accountKey, hints);
    const mergedHeaders = buildHeadersForProfile(profile, {
      ...(baseOptions.http && baseOptions.http.headers ? baseOptions.http.headers : {}),
      ...(baseOptions.headers || {}),
    });

    return {
      ...baseOptions,
      headers: mergedHeaders,
      http: {
        ...(baseOptions.http || {}),
        headers: mergedHeaders,
      },
      ws: {
        ...(baseOptions.ws || {}),
        headers: {
          ...(baseOptions.ws && baseOptions.ws.headers ? baseOptions.ws.headers : {}),
          'User-Agent': profile.browserUserAgent,
          Origin: 'https://discord.com',
        },
      },
      __humanProfile: profile,
    };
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
    this.loginQueue = options.loginQueue || new StaggeredLoginQueue(options.loginQueueOptions || {});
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
      });
    }
    return this.accountStates.get(key);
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

  nextIntervalMs(accountKey, baseIntervalMs, options = {}) {
    const minMs = Math.max(1000, Number(options.minMs) || 5000);
    const maxMs = Math.max(minMs, Number(options.maxMs) || 3600000);
    const sigma = clamp(Number(options.sigma) || 0.32, 0.08, 0.9);
    const circ = options.useCircadian === false ? 1 : this.getCircadianMultiplier(accountKey);
    const scaledBase = Math.max(minMs, (Number(baseIntervalMs) || minMs) * circ);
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
    const presets = {
      read: { base: 1800, sigma: 0.4, min: 700, max: 7000 },
      click: { base: 1400, sigma: 0.35, min: 650, max: 5500 },
      type: { base: 2200, sigma: 0.38, min: 900, max: 8500 },
      voiceSwitch: { base: 1900, sigma: 0.35, min: 800, max: 6500 },
    };
    const cfg = presets[kind] || presets.click;
    return logNormalDelay(cfg.base * circ, cfg.sigma, cfg.min, cfg.max);
  }

  stepDelayMs(accountKey, kind = 'voiceSwitch', fallbackMs = 900) {
    const circ = this.getCircadianMultiplier(accountKey);
    const presets = {
      offStep: { base: 550, sigma: 0.3, min: 250, max: 1400 },
      onStep: { base: 850, sigma: 0.32, min: 350, max: 2200 },
      rotStep: { base: 1400, sigma: 0.35, min: 650, max: 4500 },
      voiceSwitch: { base: 1900, sigma: 0.35, min: 800, max: 6500 },
    };
    const cfg = presets[kind] || { base: fallbackMs, sigma: 0.3, min: 200, max: 5000 };
    return logNormalDelay(cfg.base * circ, cfg.sigma, cfg.min, cfg.max);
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
}

function createHumanBehaviorSuite(options = {}) {
  const profileStore = new ClientProfileStore(options);
  const loginQueue = new StaggeredLoginQueue(options.loginQueueOptions || {});
  const simulator = new HumanBehaviorSimulator({ profileStore, loginQueue, ...options });

  return {
    // server.js calls these while connecting. Accounts connect with the options
    // they are given and no made-up device identity, so a rename moves nothing.
    profiles: {
      makeClientOptions: (accountName, baseOptions = {}) => ({ ...baseOptions }),
      migrateAccountName: () => {},
    },
    behavior: {
      pauseAfterReady: () => sleep(1000),
    },
    profileStore,
    loginQueue,
    simulator,
    PROFILE_CATALOG,
    sleep,
    clamp,
    uniformJitterDelay,
    normalJitterDelay,
    logNormalDelay,
    exponentialBackoffDelay,
    buildSuperProperties,
    buildHeadersForProfile,
    isNonRetryableAuthError,
  };
}

module.exports = {
  DEFAULT_PROFILE_STORE_PATH,
  PROFILE_CATALOG,
  ClientProfileStore,
  StaggeredLoginQueue,
  HumanBehaviorSimulator,
  createHumanBehaviorSuite,
  sleep,
  clamp,
  uniformJitterDelay,
  normalJitterDelay,
  logNormalDelay,
  exponentialBackoffDelay,
  buildSuperProperties,
  buildHeadersForProfile,
  isNonRetryableAuthError,
};
