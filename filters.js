'use strict';

/**
 * filters.js
 * All pair-level filtering logic.
 * Thresholds are read from environment variables with sensible defaults.
 */

const { checkCopycat } = require('./copycat');

const MIN_LIQUIDITY_USD    = parseFloat(process.env.MIN_LIQUIDITY_USD)  || 5_000;
const MIN_VOLUME_5M        = parseFloat(process.env.MIN_VOLUME_5M)      || 500;
const MIN_TX_COUNT_5M      = parseInt(process.env.MIN_TX_COUNT_5M,  10) || 10;
const MAX_PAIR_AGE_MINUTES = parseInt(process.env.MAX_PAIR_AGE_MINUTES, 10) || 30;

/** @param {object} pair - DexScreener pair object */
function isSolana(pair) {
  return pair.chainId === 'solana';
}

/**
 * Returns true if the pair was created within MAX_PAIR_AGE_MINUTES.
 * DexScreener provides pairCreatedAt as a Unix timestamp in milliseconds.
 */
function isNewPair(pair) {
  if (!pair.pairCreatedAt) return false;
  const ageMs      = Date.now() - Number(pair.pairCreatedAt);
  const ageMinutes = ageMs / 1000 / 60;
  return ageMinutes >= 0 && ageMinutes <= MAX_PAIR_AGE_MINUTES;
}

/** Minimum liquidity in USD. */
function hasSufficientLiquidity(pair) {
  const liq = pair.liquidity?.usd ?? 0;
  return liq >= MIN_LIQUIDITY_USD;
}

/** Minimum 5-minute volume in USD. */
function hasSufficientVolume(pair) {
  const vol = pair.volume?.m5 ?? 0;
  return vol >= MIN_VOLUME_5M;
}

/** Minimum combined buys + sells in the last 5 minutes. */
function hasSufficientTransactions(pair) {
  const buys  = pair.txns?.m5?.buys  ?? 0;
  const sells = pair.txns?.m5?.sells ?? 0;
  return (buys + sells) >= MIN_TX_COUNT_5M;
}

/**
 * Master filter — runs all synchronous checks in short-circuit order,
 * then the async F3 CMSS copycat check as a final gate.
 *
 * F3 CMSS:
 *   - Disabled by default (CMSS_ENABLED=false).
 *   - When enabled, any pair whose name/symbol mimics a trending or
 *     recently-alerted token is filtered out (passed=false) so it never
 *     reaches the alert path. This is different from the BCVS/CEBER/MSIS
 *     modifiers which only adjust the rugscan score.
 *   - On error or skip the check is treated as PASS (fail-open) so an API
 *     hiccup never blocks all alerts.
 *
 * Return shape: { passed: boolean, cmss: object|null }
 *   - passed   — true if the pair survived every filter (alert it)
 *   - cmss     — the raw result from checkCopycat (PASS/FAIL/SKIPPED) so
 *                the alert renderer can show a visible CMSS line. null
 *                when the pair was rejected before CMSS ran or CMSS
 *                errored (fail-open).
 *
 * @param {object} pair
 * @returns {Promise<{passed: boolean, cmss: object|null}>}
 */
async function applyFilters(pair) {
  if (!isSolana(pair))                  return { passed: false, cmss: null };
  if (!isNewPair(pair))                 return { passed: false, cmss: null };
  if (!hasSufficientLiquidity(pair))    return { passed: false, cmss: null };
  if (!hasSufficientVolume(pair))       return { passed: false, cmss: null };
  if (!hasSufficientTransactions(pair)) return { passed: false, cmss: null };

  let cmss = null;
  try {
    cmss = await checkCopycat(pair);
    if (cmss && cmss.ok === false) {
      const sym = pair.baseToken?.symbol ?? pair.baseToken?.address ?? '?';
      const matched = cmss.details?.matched;
      console.log(
        `[CMSS] 🪞 Filtered copycat ${sym} — ${cmss.reason}` +
        (matched ? ` (vs "${matched.name || matched.symbol}")` : '')
      );
      return { passed: false, cmss };
    }
  } catch (err) {
    // Fail-open: never let copycat errors block alerts.
    console.warn(`[CMSS] check errored, treating as PASS: ${err.message}`);
    cmss = null;
  }

  return { passed: true, cmss };
}

module.exports = {
  applyFilters,
  isSolana,
  isNewPair,
  hasSufficientLiquidity,
  hasSufficientVolume,
  hasSufficientTransactions,
  // Expose thresholds for logging in index.js
  MIN_LIQUIDITY_USD,
  MIN_VOLUME_5M,
  MIN_TX_COUNT_5M,
  MAX_PAIR_AGE_MINUTES,
};
