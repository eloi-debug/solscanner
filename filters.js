'use strict';

/**
 * filters.js
 * All pair-level filtering logic.
 * Thresholds are read from environment variables with sensible defaults.
 */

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
 * Master filter — runs all checks in short-circuit order.
 * @param {object} pair
 * @returns {boolean}
 */
function applyFilters(pair) {
  if (!isSolana(pair))                return false;
  if (!isNewPair(pair))               return false;
  if (!hasSufficientLiquidity(pair))  return false;
  if (!hasSufficientVolume(pair))     return false;
  if (!hasSufficientTransactions(pair)) return false;
  return true;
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
