'use strict';

/**
 * scanner.js
 * Fetches newly listed Solana token profiles from DexScreener,
 * retrieves their pair data, applies filters, runs RugCheck,
 * and triggers Telegram alerts.
 */

const axios = require('axios');

const { applyFilters }            = require('./filters');
const { sendAlert }               = require('./telegram');
const { recordAlert }             = require('./digestRecorder');
const { hasAlerted, markAlerted } = require('./storage');
const { recordAlertName }         = require('./alertHistory');

// ─── DexScreener endpoints ───────────────────────────────────────────────────
const PROFILES_URL = 'https://api.dexscreener.com/token-profiles/latest/v1';
const PAIRS_URL    = 'https://api.dexscreener.com/latest/dex/tokens';

// ─── Rate-limit safety ───────────────────────────────────────────────────────
const REQUEST_DELAY_MS  = 350;
const TELEGRAM_DELAY_MS = 600;

// ─── Rugscan backend ─────────────────────────────────────────────────────────
const RUGSCAN_URL = process.env.RUGSCAN_URL || 'http://localhost:8000';
// F3: scan timeout cut from 90s to 20s. A token still un-scannable after 20s
// is not a profitable early entry; a longer ceiling just lets one hung mint
// freeze the whole tick. Env-configurable for ops tuning.
const RUGSCAN_TIMEOUT_MS = parseInt(process.env.RUGSCAN_TIMEOUT_MS, 10) || 20_000;
// F11: the safe-score cut, pinned to rugscan's 0–100 scale. Default 50
// preserves prior hard-coded behaviour; env-configurable for tuning.
const SAFE_SCORE_THRESHOLD = parseFloat(process.env.SAFE_SCORE_THRESHOLD) || 50;

/**
 * Calls the local rugscan Python backend to score a token.
 * Returns score, label, failing flags, full checks array.
 *
 * @param {string} tokenAddress
 * @returns {Promise<{
 *   safe: boolean,
 *   score: number|null,
 *   label: string|null,
 *   flags: string[],
 *   checks: object[]
 * }>}
 */
async function checkRug(tokenAddress) {
  try {
    const res = await axios.post(
      `${RUGSCAN_URL}/api/scan/bundles`,
      { mint_address: tokenAddress },
      { timeout: RUGSCAN_TIMEOUT_MS }
    );

    const risk = res.data?.risk ?? res.data;
    if (!risk) {
      console.warn(`[RugScan] Empty response for ${tokenAddress}`);
      return { safe: false, definitive: false, score: null, label: null, flags: ['rugscan returned empty response'], checks: [], bundles: null, volumeAuthenticity: null, riskModifiers: {} };
    }

    const score  = risk.score  ?? null;   // 0–100
    const label  = risk.label  ?? null;   // 'Good' | 'Warning' | 'Danger'
    const checks = risk.checks ?? [];     // full check objects
    const bundles = res.data?.bundles ?? null;
    // X1: warn when a successful response is missing keys we expect, so
    // silent rugscan contract drift (e.g. bundles moved under risk) is visible
    // in the logs rather than rendering a degraded alert that looks normal.
    for (const key of ['bundles', 'volume_authenticity']) {
      if (!(key in res.data)) {
        console.warn(`[RugScan] ⚠️  response for ${tokenAddress.slice(0, 8)}… missing expected key "${key}" — possible contract drift`);
      }
    }
    if (!('risk_modifiers' in res.data) && !('risk_modifiers' in risk)) {
      console.warn(`[RugScan] ⚠️  response for ${tokenAddress.slice(0, 8)}… missing expected key "risk_modifiers" — possible contract drift`);
    }
    // F3 PR-A: 0–100 wash-trade score + per-sub-score breakdown.
    // null when rugscan is older or volume_authenticity could not be computed.
    const volumeAuthenticity = res.data?.volume_authenticity ?? null;
    // F1 BCVS + future F2/F4 risk modifiers. Object keyed by modifier name
    // (e.g. { bcvs: {...} }). Always an object — empty when rugscan is older
    // or every modifier is disabled. Safe to ignore on the alert path; only
    // used to enrich the Telegram message.
    const riskModifiers = res.data?.risk_modifiers ?? risk.risk_modifiers ?? {};

    // Human-readable flags for any failing checks
    const flags = checks
      .filter((c) => c.status === 'fail')
      .map((c) => c.label);

    // A "safe" verdict requires a real score at/above the configurable
    // threshold AND a non-Danger label (F11). When score is null the response
    // had no usable risk payload — treat as transient (don't blacklist).
    const safe = label !== 'Danger' && score !== null && score >= SAFE_SCORE_THRESHOLD;
    // F4: a definitive verdict means rugscan actually scored the token
    // (real score present). Without a score the result is transient/unknown
    // and the pair must stay eligible for re-scan on the next tick.
    const definitive = score !== null;

    const lpCheck = checks.find((c) => c.id === 'lp_burn');
    const lpSummary = lpCheck?.burned_pct != null
      ? `LP ${lpCheck.burned_pct}% burned`
      : '';

    console.log(
      `[RugScan] ${tokenAddress.slice(0, 8)}… | ` +
      `Score: ${score ?? 'N/A'} | Label: ${label || 'N/A'}` +
      (flags.length  ? ` | Flags: ${flags.join(', ')}` : '') +
      (lpSummary     ? ` | ${lpSummary}` : '')
    );

    return { safe, definitive, score, label, flags, checks, bundles, volumeAuthenticity, riskModifiers };

  } catch (err) {
    // Timeout / network error / 5xx — transient. The pair is NOT blacklisted
    // (definitive:false) so it is retried next tick while still fresh (F4).
    console.warn(`[RugScan] ❌ Could not reach rugscan for ${tokenAddress}: ${err.message}`);
    return { safe: false, definitive: false, score: null, label: null, flags: ['rugscan unreachable'], checks: [], bundles: null, volumeAuthenticity: null, riskModifiers: {} };
  }
}

// ─── DexScreener helpers ─────────────────────────────────────────────────────

async function fetchLatestProfiles() {
  try {
    const res  = await axios.get(PROFILES_URL, { timeout: 12_000 });
    const data = res.data;
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.error('[Scanner] Failed to fetch latest profiles:', err.message);
    return [];
  }
}

async function fetchPairsForToken(tokenAddress) {
  try {
    const res = await axios.get(`${PAIRS_URL}/${tokenAddress}`, { timeout: 12_000 });
    return res.data?.pairs ?? [];
  } catch (err) {
    const status = err.response?.status ?? 'ERR';
    console.warn(`[Scanner] (${status}) Could not fetch pairs for ${tokenAddress}: ${err.message}`);
    return [];
  }
}

/**
 * F1: fetch pairs for many token addresses in batched GETs. DexScreener's
 * `latest/dex/tokens/{addrs}` accepts up to 30 comma-separated addresses
 * (the CMSS path already relies on this). Returns a flat array of pair
 * objects across all requested tokens; callers group by baseToken.address.
 * One REQUEST_DELAY_MS sleep per chunk (not per token) replaces the old
 * per-profile sleep that scaled latency with feed size.
 *
 * @param {string[]} addrs
 * @returns {Promise<object[]>}
 */
async function fetchPairsForTokens(addrs) {
  const out = [];
  const chunks = chunkArray(addrs, 30);
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) await sleep(REQUEST_DELAY_MS);
    const chunk = chunks[i];
    try {
      const res = await axios.get(`${PAIRS_URL}/${chunk.join(',')}`, { timeout: 12_000 });
      const pairs = res.data?.pairs ?? [];
      if (Array.isArray(pairs)) out.push(...pairs);
    } catch (err) {
      const status = err.response?.status ?? 'ERR';
      console.warn(`[Scanner] (${status}) Could not fetch pairs for chunk of ${chunk.length}: ${err.message}`);
    }
  }
  return out;
}

// ─── Utility ───────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ─── Per-pair processing (shared by DexScreener poll + PumpPortal WS) ─────────

/**
 * Run the full filter → rugscan → alert pipeline for a single pair.
 * Shared between the DexScreener poll loop and the PumpPortal WS feed so both
 * sources go through the same dedup, filters, and alert path.
 *
 * F13: callers wrap this so one bad pair can't abort an entire tick. This
 * function is itself defensive but the per-pair try/catch is the backstop.
 *
 * @returns {Promise<'alerted'|'seen'|'filtered'|'rug'|'skip'>}
 */
async function processPair(pair) {
  const pairAddress = pair?.pairAddress;
  if (!pairAddress) return 'skip';
  if (hasAlerted(pairAddress)) return 'seen';

  // applyFilters is async (CMSS does an HTTP call on cache-miss).
  // Returns { passed, cmss } so the CMSS result can be rendered on the alert.
  const filterResult = await applyFilters(pair);
  if (!filterResult.passed) return 'filtered';

  const tokenAddress = pair.baseToken?.address;
  const rug = await checkRug(tokenAddress);

  if (!rug.safe) {
    console.log(
      `[Scanner] 🚩 RugCheck failed — ${pair.baseToken?.symbol ?? tokenAddress}` +
      (rug.flags.length ? ` [${rug.flags.join(', ')}]` : '')
    );
    // F4: only blacklist on a definitive unsafe verdict (real score present).
    // Transient failures (unreachable / timeout / empty response) leave the
    // pair eligible for re-scan next tick while it is still fresh.
    if (rug.definitive) markAlerted(pairAddress);
    return 'rug';
  }

  // Log to digest DB (best-effort; never blocks alert send).
  const honeypotCheck = (rug.checks || []).find((c) => c.id === 'honeypot');
  recordAlert({
    pair, score: rug.score, label: rug.label,
    bundles: rug.bundles, volumeAuthenticity: rug.volumeAuthenticity,
    honeypotStatus: honeypotCheck ? honeypotCheck.status : null,
  });

  // Pass score, full checks array, label, and any risk-modifier payloads
  // (e.g. BCVS) to the alert. riskModifiers may be empty — telegram.js
  // only renders modifier lines for keys that are present and enabled.
  await sendAlert(
    pair, rug.score, rug.checks, rug.label,
    rug.bundles, rug.volumeAuthenticity, rug.riskModifiers,
    filterResult.cmss,
  );
  markAlerted(pairAddress);
  recordAlertName({
    name:   pair.baseToken?.name,
    symbol: pair.baseToken?.symbol,
    alerted_at: Date.now(),
  });
  return 'alerted';
}

// ─── Main scan ───────────────────────────────────────────────────────────────

/**
 * One DexScreener poll tick.
 * @returns {Promise<{alerts: number, candidates: number}>}
 *   candidates = number of Solana profiles seen this tick (feeds the F12
 *   empty-feed alarm — zero means the discovery source produced nothing).
 */
async function scan() {
  console.log(`\n[Scanner] 🔍 Scan started — ${new Date().toISOString()}`);

  const profiles       = await fetchLatestProfiles();
  const solanaProfiles = profiles.filter((p) => p.chainId === 'solana');

  console.log(`[Scanner] Profiles fetched: ${profiles.length} total, ${solanaProfiles.length} on Solana.`);

  let alertCount    = 0;
  let skippedSeen   = 0;
  let skippedFilter = 0;
  let skippedRug    = 0;

  // F1: one (or few) batched GET(s) for all profile addresses instead of N
  // serial GETs with a 350ms sleep each. Group returned pairs by base token.
  const addrs = solanaProfiles.map((p) => p.tokenAddress).filter(Boolean);
  const allPairs = await fetchPairsForTokens(addrs);

  for (const pair of allPairs) {
    // F13: isolate each pair so one throw can't abort the rest of the tick.
    try {
      const result = await processPair(pair);
      if (result === 'alerted') {
        alertCount++;
        // Throttle only after an actual send (F9-adjacent): non-alerting
        // pairs no longer pay the Telegram delay.
        await sleep(TELEGRAM_DELAY_MS);
      } else if (result === 'seen')     { skippedSeen++; }
      else if (result === 'filtered')   { skippedFilter++; }
      else if (result === 'rug')        { skippedRug++; }
    } catch (e) {
      console.warn(`[Scanner] pair ${pair?.pairAddress ?? '?'} errored: ${e.message}`);
    }
  }

  console.log(
    `[Scanner] ✅ Scan complete — ` +
    `alerts: ${alertCount} | filtered out: ${skippedFilter} | ` +
    `rug flagged: ${skippedRug} | already seen: ${skippedSeen}`
  );

  return { alerts: alertCount, candidates: solanaProfiles.length };
}

module.exports = { scan, checkRug, processPair };
