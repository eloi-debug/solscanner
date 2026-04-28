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

const { applyFilters }            = require('./filters');
const { sendAlert }               = require('./telegram');
const { hasAlerted, markAlerted } = require('./storage');

// ─── DexScreener endpoints ───────────────────────────────────────────────────
const PROFILES_URL = 'https://api.dexscreener.com/token-profiles/latest/v1';
const PAIRS_URL    = 'https://api.dexscreener.com/latest/dex/tokens';

// ─── Rate-limit safety ───────────────────────────────────────────────────────
const REQUEST_DELAY_MS  = 350;
const TELEGRAM_DELAY_MS = 600;

// ─── Rugscan backend ─────────────────────────────────────────────────────────
// Start your rugscan server before running this:
//   cd C:\Users\eloim\Desktop\Trenches\rugscan\backend && python server.py
const RUGSCAN_URL = process.env.RUGSCAN_URL || 'http://localhost:8000';

/**
 * Calls the local rugscan Python backend to score a token.
 * Extracts score, label, failing check flags, and LP burn data.
 *
 * @param {string} tokenAddress - Solana mint address
 * @returns {Promise<{
 *   safe: boolean,
 *   score: number|null,
 *   flags: string[],
 *   lpBurn: { burned_pct: number|null, locked_pct: number|null, locker: string|null } | null
 * }>}
 */
async function checkRug(tokenAddress) {
  try {
    const res = await axios.get(`${RUGSCAN_URL}/api/scan/${tokenAddress}`, {
      timeout: 60_000,
    });

    const risk = res.data?.risk ?? res.data;
    if (!risk) {
      console.warn(`[RugScan] Empty response for ${tokenAddress}`);
      return { safe: false, score: null, flags: ['rugscan returned empty response'], lpBurn: null };
    }

    const score  = risk.score  ?? null;  // 0–100
    const label  = risk.label  ?? '';    // 'Good' | 'Warning' | 'Danger'
    const checks = risk.checks ?? [];

    // Collect human-readable labels for any failing checks
    const flags = checks
      .filter((c) => c.status === 'fail')
      .map((c) => c.label);

    // Extract LP burn check if present
    const lpCheck = checks.find((c) => c.id === 'lp_burn') ?? null;
    const lpBurn  = lpCheck
      ? {
          burned_pct: lpCheck.burned_pct  ?? null,
          locked_pct: lpCheck.locked_pct  ?? null,
          locker:     lpCheck.locker      ?? null,
        }
      : null;

    // 'Danger' = score < 50 in rugscan logic
    const safe = label !== 'Danger' && score !== null && score >= 50;

    console.log(
      `[RugScan] ${tokenAddress.slice(0, 8)}… | ` +
      `Score: ${score ?? 'N/A'} | Label: ${label || 'N/A'}` +
      (flags.length  ? ` | Flags: ${flags.join(', ')}` : '') +
      (lpBurn?.burned_pct != null ? ` | LP Burned: ${lpBurn.burned_pct}%` : '')
    );

    return { safe, score, flags, lpBurn };

  } catch (err) {
    // Rugscan unreachable — fail closed (block alert, don't skip silently)
    console.warn(`[RugScan] ❌ Could not reach rugscan for ${tokenAddress}: ${err.message}`);
    return { safe: false, score: null, flags: ['rugscan unreachable'], lpBurn: null };
  }
}

// ─── DexScreener helpers ─────────────────────────────────────────────────────

/**
 * Fetch the latest token profiles from DexScreener.
 * @returns {Promise<object[]>}
 */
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

  const profiles       = await fetchLatestProfiles();
  const solanaProfiles = profiles.filter((p) => p.chainId === 'solana');

  console.log(
    `[Scanner] Profiles fetched: ${profiles.length} total, ${solanaProfiles.length} on Solana.`
  );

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

      // ── Already alerted? ───────────────────────────────────────
      if (hasAlerted(pairAddress)) {
        skippedSeen++;
        continue;
      }

      // ── Filter ─────────────────────────────────────────────────
      if (!applyFilters(pair)) {
        skippedFilter++;
        continue;
      }

      // ── RugCheck ───────────────────────────────────────────────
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

      // ── Alert ──────────────────────────────────────────────────
      await sendAlert(pair, rug.score, rug.lpBurn);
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
