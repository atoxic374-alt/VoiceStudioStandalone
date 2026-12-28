'use strict';

/**
 * Fetches current public browser versions and Discord's web BUILD_NUMBER,
 * merges them into data/device-catalog.json without touching identity fields
 * (OS, locale, timezone, id) or unverified legacy entries, and bumps the
 * revision only when a value actually changes.
 *
 * Usage:
 *   npm run update-catalog
 *   node scripts/update-device-catalog.js --dry-run
 */

const fs = require('node:fs');
const path = require('node:path');
const { PROFILE_CATALOG, CATALOG_REVISION, loadCatalogOverride } = require('../humanBehaviorModule');

const DEFAULT_OUTPUT_PATH = path.join(__dirname, '..', 'data', 'device-catalog.json');
const FETCH_TIMEOUT_MS = 12_000;

function majorOf(version) {
  const match = /^(\d+)/.exec(String(version || '').trim());
  return match ? match[1] : null;
}

function isVersion(value) {
  return /^\d+(?:\.\d+){1,3}$/.test(String(value || '').trim());
}

async function fetchJson(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function fetchChromeStableVersion(platform = 'win', fetchImpl = fetch) {
  const url = `https://versionhistory.googleapis.com/v1/chrome/platforms/${platform}/channels/stable/versions`;
  const data = await fetchJson(url, fetchImpl);
  const version = data?.versions?.[0]?.version;
  return isVersion(version) ? version : null;
}

async function fetchEdgeStableVersion(fetchImpl = fetch) {
  const url = 'https://edgeupdates.microsoft.com/api/products?view=enterprise';
  const products = await fetchJson(url, fetchImpl);
  const stable = Array.isArray(products) ? products.find((p) => p?.Product === 'Stable') : null;
  const releases = Array.isArray(stable?.Releases) ? stable.Releases : [];
  const winRelease = releases.find((r) => r?.Platform === 'Windows' && r?.Architecture === 'x64') || releases[0];
  const version = winRelease?.ProductVersion;
  return isVersion(version) ? version : null;
}

async function fetchFirefoxStableVersion(fetchImpl = fetch) {
  const data = await fetchJson('https://product-details.mozilla.org/1.0/firefox_versions.json', fetchImpl);
  const version = data?.LATEST_FIREFOX_VERSION;
  return isVersion(version) ? version : null;
}

async function fetchDiscordWebBuildNumber(fetchImpl = fetch) {
  const response = await fetchImpl('https://discord.com/login', {
    headers: { accept: 'text/html' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  const direct = /"BUILD_NUMBER"\s*:\s*"?(\d{5,9})"?/.exec(html);
  if (direct) return Number(direct[1]);
  const fallback = /BUILD_NUMBER["']?\s*[:=]\s*["']?(\d{5,9})/.exec(html);
  return fallback ? Number(fallback[1]) : null;
}

function applyFetchedVersionsToCatalog(baseCatalog, fetched = {}) {
  let changed = false;
  const catalog = baseCatalog.map((entry) => {
    const next = { ...entry };
    const browser = String(entry?.browser || '').toLowerCase();
    const os = String(entry?.os || '').toLowerCase();

    if (browser === 'discord client') {
      return next;
    }

    if (Number.isInteger(fetched.discordBuildNumber) && fetched.discordBuildNumber > 0) {
      if (next.clientBuildNumber !== fetched.discordBuildNumber) {
        next.clientBuildNumber = fetched.discordBuildNumber;
        changed = true;
      }
    }

    if (browser === 'chrome') {
      const version = os.includes('mac')
        ? (fetched.chromeMac || fetched.chromeWin)
        : (fetched.chromeWin || fetched.chromeMac);
      const major = majorOf(version);
      if (isVersion(version) && major) {
        const ua = os.includes('mac')
          ? `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
          : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
        if (next.browserVersion !== version || next.browserUserAgent !== ua) {
          next.browserVersion = version;
          next.browserUserAgent = ua;
          changed = true;
        }
      }
    } else if (browser === 'edge') {
      const version = fetched.edgeWin;
      const major = majorOf(version);
      if (isVersion(version) && major) {
        const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`;
        if (next.browserVersion !== version || next.browserUserAgent !== ua) {
          next.browserVersion = version;
          next.browserUserAgent = ua;
          changed = true;
        }
      }
    } else if (browser === 'firefox') {
      const version = fetched.firefox;
      const major = majorOf(version);
      if (isVersion(version) && major) {
        const ua = `Mozilla/5.0 (X11; Linux x86_64; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`;
        if (next.browserVersion !== version || next.browserUserAgent !== ua) {
          next.browserVersion = version;
          next.browserUserAgent = ua;
          changed = true;
        }
      }
    }

    return next;
  });

  return { catalog, changed };
}

async function fetchAllSources(fetchImpl = fetch) {
  const tasks = [
    ['chromeWin', () => fetchChromeStableVersion('win', fetchImpl)],
    ['chromeMac', () => fetchChromeStableVersion('mac', fetchImpl)],
    ['edgeWin', () => fetchEdgeStableVersion(fetchImpl)],
    ['firefox', () => fetchFirefoxStableVersion(fetchImpl)],
    ['discordBuildNumber', () => fetchDiscordWebBuildNumber(fetchImpl)],
  ];
  const fetched = {};
  const warnings = [];
  await Promise.all(
    tasks.map(async ([key, fn]) => {
      try {
        const value = await fn();
        if (value !== null && value !== undefined) fetched[key] = value;
        else warnings.push(`${key}: no usable value returned`);
      } catch (error) {
        warnings.push(`${key}: ${error.message}`);
      }
    })
  );
  return { fetched, warnings };
}

function writeAtomicJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const outputPath = process.env.DEVICE_CATALOG_PATH
    ? path.resolve(process.env.DEVICE_CATALOG_PATH)
    : DEFAULT_OUTPUT_PATH;

  const existing = loadCatalogOverride(outputPath, () => {});
  const baseCatalog = Array.isArray(existing.catalog) && existing.catalog.length > 0
    ? existing.catalog
    : PROFILE_CATALOG;
  const baseRevision = Number.isFinite(existing.catalogRevision)
    ? existing.catalogRevision
    : CATALOG_REVISION;

  const { fetched, warnings } = await fetchAllSources();
  for (const warning of warnings) console.warn(`[catalog] skipped ${warning}`);

  const { catalog, changed } = applyFetchedVersionsToCatalog(baseCatalog, fetched);
  const reviewedAt = new Date().toISOString().slice(0, 10);
  const revision = changed ? baseRevision + 1 : baseRevision;
  const payload = { revision, reviewedAt, catalog };

  if (dryRun) {
    console.log(JSON.stringify({ changed, fetched, revision, reviewedAt }, null, 2));
    return;
  }

  writeAtomicJson(outputPath, payload);
  console.log(`[catalog] wrote ${path.relative(process.cwd(), outputPath)} (revision ${revision}, changed=${changed}, reviewedAt=${reviewedAt})`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[catalog] update failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  applyFetchedVersionsToCatalog,
  fetchAllSources,
  fetchChromeStableVersion,
  fetchEdgeStableVersion,
  fetchFirefoxStableVersion,
  fetchDiscordWebBuildNumber,
};
