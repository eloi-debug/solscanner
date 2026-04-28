'use strict';

/**
 * scanner.js
 * Fetches newly listed Solana token profiles from DexScreener,
 * retrieves their pair data, applies filters, runs RugCheck,
 * and triggers Telegram alerts.
 *
 * DexScreener API endpoints used:
 *   GET https://api.dexscreener.com/token-profiles/latest/v1
 *     → Returns the ~30 most recently listed token profiles across all chains.
 *   GET https://api.dexscreener.com/latest/dex/tokens/{tokenAddress}
 *     → Returns all DEX pairs for a given token address.
 */

const axios = require('axios');

const { applyFilters }        = require('./filters');
const { sendAlert }           = require('./telegram');
const { hasAlerted, markAlerted } = require('./storage');

// ─── DexScreener endpoints ───────────────────────────────────────────────────
const PROFILES_URL = 'https://api.dexscreener.com/token-profiles/latest/v1';
const PAIRS_URL    = 'https://api.dexscreener.com/latest/dex/tokens';

// ─── Rate-limit safety ───────────────────────────────────────────────────────
// Small delay between per-token pair requests to respect DexScreener's limits.
const REQUEST_DELAY_MS = 350;
// Delay between Telegram sends (avoid hitting bot API rate limits).
const TELEGRAM_DELAY_MS = 600;

// ─── RugCheck ────────────────────────────────────────────────────────────────

/**
 * Placeholder RugCheck function.
 * Replace this with your existing RugCheck logic.
 *
 * Expected return shape:
 *   { safe: boolean, score: number|null, flags: string[] }
 *
 * Examples:
 *   { safe: true,  score: 88,   flags: [] }
 *   { safe: false, score: 15,   flags: ['mint authority enabled', 'no LP lock'] }
 *
 * @param {string} tokenAddress - Solana token mint address
 * @returns {Promise<{ safe: boolean, score: number|null, flags: string[] }>}
 */
async function checkRug(tokenAddress) { // eslint-disable-line no-unused-vars
  // ──────────────────────────────────────────────────────────────
  // TODO: Replace with your real RugCheck implementation.
  // ──────────────────────────────────────────────────────────────
  return { safe: true, score: null, flags: [] };
}

// ─── DexScreener helpers ─────────────────────────────────────────────────────

/**
 * Fetch the latest token profiles from DexScreener.
 * Returns an array of profile objects (each has chainId + tokenAddress).
 * @returns {Promise<object[]>}
 */
async function fetchLatestProfiles() {
  try {
    const res = await axios.get(PROFILES_URL, { timeout: 12_000 });
    const data = res.data;
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.error('[Scanner] Failed to fetch latest profiles:', err.message);
    return [];
  }
}

/**
 * Fetch all DEX pairs for a single token address.
 * @param {string} tokenAddress
 * @returns {Promise<object[]>}
 */
async function fetchPairsForToken(tokenAddress) {
  try {
    const res = await axios.get(`${PAIRS_URL}/${tokenAddress}`, { timeout: 12_000 });
    return res.data?.pairs ?? [];
  } catch (err) {
    // 429 / 5xx surface here — log and return empty so the loop continues.
    const status = err.response?.status ?? 'ERR';
    console.warn(`[Scanner] (${status}) Could not fetch pairs for ${tokenAddress}: ${err.message}`);
    return [];
  }
}

// ─── Utility ─────────────────────────────────────────────────────────────────

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Main scan ───────────────────────────────────────────────────────────────

/**
 * One full scan cycle:
 *  1. Fetch latest token profiles
 *  2. Filter to Solana only
 *  3. For each token, fetch pairs and apply all filters
 *  4. Run RugCheck on passing pairs
 *  5. Send Telegram alert and mark pair as alerted
 */
async function scan() {
  console.log(`\n[Scanner] 🔍 Scan started — ${new Date().toISOString()}`);

  const profiles      = await fetchLatestProfiles();
  const solanaProfiles = profiles.filter((p) => p.chainId === 'solana');

  console.log(
    `[Scanner] Profiles fetched: ${profiles.length} total, ${solanaProfiles.length} on Solana.`
  );

  let alertCount   = 0;
  let skippedSeen  = 0;
  let skippedFilter = 0;
  let skippedRug   = 0;

  for (const profile of solanaProfiles) {
    const tokenAddress = profile.tokenAddress;
    if (!tokenAddress) continue;

    await sleep(REQUEST_DELAY_MS);

    const pairs = await fetchPairsForToken(tokenAddress);

    for (const pair of pairs) {
      const pairAddress = pair.pairAddress;
      if (!pairAddress) continue;

      // ── Already alerted? ─────────────────────────────────────
      if (hasAlerted(pairAddress)) {
        skippedSeen++;
        continue;
      }

      // ── Filter ───────────────────────────────────────────────
      if (!applyFilters(pair)) {
        skippedFilter++;
        continue;
      }

      // ── RugCheck ─────────────────────────────────────────────
      const rug = await checkRug(tokenAddress);

      if (!rug.safe) {
        console.log(
          `[Scanner] 🚩 RugCheck failed — ${pair.baseToken?.symbol ?? tokenAddress}` +
          (rug.flags.length ? ` [${rug.flags.join(', ')}]` : '')
        );
        // Mark as seen so we don't re-evaluate this pair next cycle.
        markAlerted(pairAddress);
        skippedRug++;
        continue;
      }

      // ── Alert ─────────────────────────────────────────────────
      await sendAlert(pair);
      markAlerted(pairAddress);
      alertCount++;

      await sleep(TELEGRAM_DELAY_MS);
    }
  }

  console.log(
    `[Scanner] ✅ Scan complete — ` +
    `alerts: ${alertCount} | ` +
    `filtered out: ${skippedFilter} | ` +
    `rug flagged: ${skippedRug} | ` +
    `already seen: ${skippedSeen}`
  );
}

module.exports = { scan, checkRug };
