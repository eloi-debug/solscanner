'use strict';

/**
 * copycat.js — F3 CMSS (Copycat Mint Similarity Score)
 *
 * Detects tokens whose name/symbol mimics:
 *   (a) currently trending / boosted Solana tokens on DexScreener
 *   (b) tokens we have ourselves recently alerted on
 *
 * String distance: Levenshtein <= LEV_MAX OR Jaro-Winkler >= JW_MIN.
 * If a match is found, the pair is FAILED → filtered out of alerts entirely.
 *
 * Default OFF — set CMSS_ENABLED=true in env to activate.
 *
 * Public API:
 *   - checkCopycat(pair) -> Promise<{ok, band, reason, details}>
 *     • ok=true  → no copycat detected (PASS)
 *     • ok=false → copycat detected (FAIL) — pair should be filtered out
 *     • ok=true (skipped) → modifier disabled / error / no data
 *
 *   - clearCacheForTests()  → reset in-memory caches for unit tests
 *   - _internals             → exported low-level helpers for tests
 */

const axios = require('axios');
const { getRecentAlertNames } = require('./alertHistory');

// ─── Config ──────────────────────────────────────────────────────────────────
const ENABLED         = String(process.env.CMSS_ENABLED || 'false').toLowerCase() === 'true';
const LEV_MAX         = parseInt(process.env.CMSS_LEV_MAX, 10)        || 2;
const JW_MIN          = parseFloat(process.env.CMSS_JW_MIN)            || 0.85;
const TRENDING_TTL_MS = (parseInt(process.env.CMSS_TRENDING_TTL_MIN, 10) || 10) * 60 * 1000;
const MIN_NAME_LEN    = parseInt(process.env.CMSS_MIN_NAME_LEN, 10)   || 4;

const BOOSTS_URL = 'https://api.dexscreener.com/token-boosts/top/v1';
const TOKENS_URL = 'https://api.dexscreener.com/tokens/v1/solana';

// ─── String-distance helpers ─────────────────────────────────────────────────

/**
 * Normalise a name or symbol for comparison:
 *  - lowercase
 *  - strip non-alphanumerics (emoji, $, whitespace, punctuation)
 */
function normalize(s) {
  if (s == null) return '';
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Classical Levenshtein edit distance (iterative, O(n*m) time, O(min) space).
 */
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  if (a.length > b.length) { const t = a; a = b; b = t; }

  const prev = new Array(a.length + 1);
  for (let i = 0; i <= a.length; i++) prev[i] = i;

  for (let j = 1; j <= b.length; j++) {
    let prevDiag = prev[0];
    prev[0] = j;
    for (let i = 1; i <= a.length; i++) {
      const tmp = prev[i];
      if (a[i - 1] === b[j - 1]) {
        prev[i] = prevDiag;
      } else {
        prev[i] = 1 + Math.min(prev[i - 1], prev[i], prevDiag);
      }
      prevDiag = tmp;
    }
  }
  return prev[a.length];
}

/**
 * Jaro similarity (0..1).
 */
function jaro(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;

  const matchWindow = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatches = new Array(a.length).fill(false);
  const bMatches = new Array(b.length).fill(false);

  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - matchWindow);
    const end   = Math.min(i + matchWindow + 1, b.length);
    for (let j = start; j < end; j++) {
      if (bMatches[j]) continue;
      if (a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  transpositions /= 2;

  return (
    matches / a.length +
    matches / b.length +
    (matches - transpositions) / matches
  ) / 3;
}

/**
 * Jaro-Winkler similarity (0..1) — boosts scores when strings share a prefix.
 */
function jaroWinkler(a, b, p = 0.1) {
  const j = jaro(a, b);
  if (j === 0) return 0;
  let prefix = 0;
  const maxPrefix = Math.min(4, a.length, b.length);
  for (let i = 0; i < maxPrefix; i++) {
    if (a[i] === b[i]) prefix++;
    else break;
  }
  return j + prefix * p * (1 - j);
}

/**
 * Returns true if `candidate` looks like a copycat of `reference`
 * based on the configured Levenshtein / Jaro-Winkler thresholds.
 *
 * Exact-match (after normalisation) is NOT counted as copycat
 * (legit re-listings of the same token shouldn't be filtered).
 * Very short names (< MIN_NAME_LEN after normalisation) are also skipped
 * to avoid false positives on generic 2-3 char tickers.
 */
function looksLikeCopycat(candidate, reference) {
  const a = normalize(candidate);
  const b = normalize(reference);
  if (!a || !b)          return false;
  if (a === b)           return false;
  if (a.length < MIN_NAME_LEN || b.length < MIN_NAME_LEN) return false;

  if (levenshtein(a, b) <= LEV_MAX) return true;
  if (jaroWinkler(a, b) >= JW_MIN)  return true;
  return false;
}

// ─── Trending-list cache (in-memory, TTL) ────────────────────────────────────

let _trendingCache = null;   // { fetchedAt: number, entries: Array<{name, symbol}> }

/**
 * Internal hook used by tests to inject a deterministic trending list.
 * Production code never calls this.
 */
function _setTrendingCacheForTests(entries) {
  _trendingCache = { fetchedAt: Date.now(), entries: entries.slice() };
}

function clearCacheForTests() {
  _trendingCache = null;
}

/**
 * Fetch the trending/boosted Solana token list from DexScreener.
 * We use the `token-boosts/top/v1` endpoint (boosted = paying for visibility,
 * i.e. the tokens copycats actually want to impersonate), then hydrate
 * name/symbol via the `/tokens/v1/solana/{addrs}` endpoint in a single batch.
 *
 * Returns a deduped array of `{name, symbol}` records — empty array on failure.
 */
async function fetchTrendingList() {
  try {
    const boostsRes = await axios.get(BOOSTS_URL, { timeout: 10_000 });
    const boosts    = Array.isArray(boostsRes.data) ? boostsRes.data : [];
    const solanaAddrs = [
      ...new Set(
        boosts
          .filter((b) => b.chainId === 'solana' && b.tokenAddress)
          .map((b) => b.tokenAddress)
      ),
    ].slice(0, 30); // DexScreener tokens endpoint allows up to 30 addrs

    if (solanaAddrs.length === 0) return [];

    const tokensRes = await axios.get(
      `${TOKENS_URL}/${solanaAddrs.join(',')}`,
      { timeout: 12_000 }
    );
    const pairs = Array.isArray(tokensRes.data) ? tokensRes.data : [];

    const seen = new Set();
    const out  = [];
    for (const p of pairs) {
      const name   = p.baseToken?.name;
      const symbol = p.baseToken?.symbol;
      const key    = `${normalize(name)}|${normalize(symbol)}`;
      if (!name && !symbol) continue;
      if (seen.has(key))    continue;
      seen.add(key);
      out.push({ name: name || '', symbol: symbol || '' });
    }
    return out;
  } catch (err) {
    console.warn(`[CMSS] Trending fetch failed: ${err.message}`);
    return [];
  }
}

/**
 * Returns the cached trending list, refreshing if stale.
 * Soft-fail: on fetch error returns whatever stale data we have (or []).
 */
async function getTrendingList() {
  const now = Date.now();
  if (_trendingCache && (now - _trendingCache.fetchedAt) < TRENDING_TTL_MS) {
    return _trendingCache.entries;
  }
  const fresh = await fetchTrendingList();
  if (fresh.length > 0) {
    _trendingCache = { fetchedAt: now, entries: fresh };
    return fresh;
  }
  // Soft-fail: keep stale cache if we have one, otherwise return [].
  return _trendingCache?.entries || [];
}

// ─── Main check ──────────────────────────────────────────────────────────────

/**
 * Run the copycat check against a DexScreener pair.
 *
 * @param {object} pair  DexScreener pair object (must have .baseToken)
 * @returns {Promise<{
 *   ok: boolean,
 *   band: 'PASS' | 'FAIL' | 'SKIPPED',
 *   reason: string,
 *   details: object
 * }>}
 */
async function checkCopycat(pair) {
  if (!ENABLED) {
    return { ok: true, band: 'SKIPPED', reason: 'CMSS_ENABLED=false', details: {} };
  }

  const candName   = pair?.baseToken?.name;
  const candSymbol = pair?.baseToken?.symbol;
  if (!candName && !candSymbol) {
    return { ok: true, band: 'SKIPPED', reason: 'no name/symbol on pair', details: {} };
  }

  // 1) Trending / boosted list
  let trending = [];
  try { trending = await getTrendingList(); }
  catch (err) {
    return { ok: true, band: 'SKIPPED', reason: `trending fetch error: ${err.message}`, details: {} };
  }

  for (const ref of trending) {
    // Don't flag the trending token AS ITS OWN copycat — exact match skipped
    // inside looksLikeCopycat via the normalised-equality short-circuit.
    if (looksLikeCopycat(candName, ref.name) || looksLikeCopycat(candSymbol, ref.symbol)) {
      return {
        ok: false,
        band: 'FAIL',
        reason: 'matches trending token',
        details: {
          source: 'dexscreener_boosts',
          candidate: { name: candName, symbol: candSymbol },
          matched:   { name: ref.name, symbol: ref.symbol },
        },
      };
    }
  }

  // 2) Own recent alert history
  let recent = [];
  try { recent = getRecentAlertNames(); }
  catch (err) {
    // Soft-fail history layer — don't block on it.
    console.warn(`[CMSS] alert history read failed: ${err.message}`);
    recent = [];
  }

  for (const ref of recent) {
    if (looksLikeCopycat(candName, ref.name) || looksLikeCopycat(candSymbol, ref.symbol)) {
      return {
        ok: false,
        band: 'FAIL',
        reason: 'matches recent alert',
        details: {
          source: 'alert_history',
          candidate: { name: candName, symbol: candSymbol },
          matched:   { name: ref.name, symbol: ref.symbol, alerted_at: ref.alerted_at },
        },
      };
    }
  }

  return {
    ok: true,
    band: 'PASS',
    reason: 'no copycat match',
    details: {
      candidate: { name: candName, symbol: candSymbol },
      trending_size: trending.length,
      history_size:  recent.length,
    },
  };
}

module.exports = {
  checkCopycat,
  clearCacheForTests,
  _internals: {
    normalize,
    levenshtein,
    jaro,
    jaroWinkler,
    looksLikeCopycat,
    _setTrendingCacheForTests,
    fetchTrendingList,
    getTrendingList,
  },
};
