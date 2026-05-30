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
      { timeout: 90_000 }
    );

    const risk = res.data?.risk ?? res.data;
    if (!risk) {
      console.warn(`[RugScan] Empty response for ${tokenAddress}`);
      return { safe: false, score: null, label: null, flags: ['rugscan returned empty response'], checks: [], bundles: null, volumeAuthenticity: null, riskModifiers: {} };
    }

    const score  = risk.score  ?? null;   // 0–100
    const label  = risk.label  ?? null;   // 'Good' | 'Warning' | 'Danger'
    const checks = risk.checks ?? [];     // full check objects
    const bundles = res.data?.bundles ?? null;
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

    // 'Danger' = score < 50 in rugscan logic
    const safe = label !== 'Danger' && score !== null && score >= 50;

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

    return { safe, score, label, flags, checks, bundles, volumeAuthenticity, riskModifiers };

  } catch (err) {
    console.warn(`[RugScan] ❌ Could not reach rugscan for ${tokenAddress}: ${err.message}`);
    return { safe: false, score: null, label: null, flags: ['rugscan unreachable'], checks: [], bundles: null, volumeAuthenticity: null, riskModifiers: {} };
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

// ─── Utility ───────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Main scan ───────────────────────────────────────────────────────────────

async function scan() {
  console.log(`\n[Scanner] 🔍 Scan started — ${new Date().toISOString()}`);

  const profiles       = await fetchLatestProfiles();
  const solanaProfiles = profiles.filter((p) => p.chainId === 'solana');

  console.log(`[Scanner] Profiles fetched: ${profiles.length} total, ${solanaProfiles.length} on Solana.`);

  let alertCount    = 0;
  let skippedSeen   = 0;
  let skippedFilter = 0;
  let skippedRug    = 0;

  for (const profile of solanaProfiles) {
    const tokenAddress = profile.tokenAddress;
    if (!tokenAddress) continue;

    await sleep(REQUEST_DELAY_MS);
    const pairs = await fetchPairsForToken(tokenAddress);

    for (const pair of pairs) {
      const pairAddress = pair.pairAddress;
      if (!pairAddress) continue;

      if (hasAlerted(pairAddress)) { skippedSeen++; continue; }
      // applyFilters is async (F3 CMSS does an HTTP call on cache-miss).
      // Returns { passed, cmss } so the CMSS result can be rendered on the alert.
      const filterResult = await applyFilters(pair);
      if (!filterResult.passed) { skippedFilter++; continue; }

      const rug = await checkRug(tokenAddress);

      if (!rug.safe) {
        console.log(
          `[Scanner] 🚩 RugCheck failed — ${pair.baseToken?.symbol ?? tokenAddress}` +
          (rug.flags.length ? ` [${rug.flags.join(', ')}]` : '')
        );
        markAlerted(pairAddress);
        skippedRug++;
        continue;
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
      // The CMSS result is threaded so telegram.js can render a visible
      // "🪞 Copycat Check: PASS" line, confirming the filter ran.
      await sendAlert(
        pair, rug.score, rug.checks, rug.label,
        rug.bundles, rug.volumeAuthenticity, rug.riskModifiers,
        filterResult.cmss,
      );
      markAlerted(pairAddress);
      // F3 CMSS: remember name/symbol so future copycats can be detected.
      recordAlertName({
        name:   pair.baseToken?.name,
        symbol: pair.baseToken?.symbol,
        alerted_at: Date.now(),
      });
      alertCount++;

      await sleep(TELEGRAM_DELAY_MS);
    }
  }

  console.log(
    `[Scanner] ✅ Scan complete — ` +
    `alerts: ${alertCount} | filtered out: ${skippedFilter} | ` +
    `rug flagged: ${skippedRug} | already seen: ${skippedSeen}`
  );
}

module.exports = { scan, checkRug };
