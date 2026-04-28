'use strict';

/**
 * telegram.js
 * Builds and sends formatted Telegram alert messages.
 */

const axios = require('axios');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID   = process.env.TELEGRAM_CHAT_ID;

/**
 * Format a number with commas and fixed decimal places.
 * Returns 'N/A' when the value is null or undefined.
 * @param {number|null|undefined} value
 * @param {number} decimals
 * @returns {string}
 */
function fmt(value, decimals = 2) {
  if (value === undefined || value === null || isNaN(Number(value))) return 'N/A';
  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * Build the Telegram message text for a pair.
 * @param {object}      pair    - DexScreener pair object
 * @param {number|null} rugScore - 0–100 score from rugscan (null if unavailable)
 * @param {{ burned_pct: number|null, locked_pct: number|null, locker: string|null } | null} lpBurn
 * @returns {string}
 */
function buildMessage(pair, rugScore = null, lpBurn = null) {
  const base       = pair.baseToken  || {};
  const liquidity  = pair.liquidity  || {};
  const volume     = pair.volume     || {};
  const txns5m     = pair.txns?.m5   || {};

  const name         = base.name    || 'Unknown';
  const symbol       = base.symbol  || '?';
  const pairAddress  = pair.pairAddress || 'N/A';
  const tokenAddress = base.address     || 'N/A';

  const liqUsd = `$${fmt(liquidity.usd)}`;

  const mcap = pair.marketCap
    ? `$${fmt(pair.marketCap)}`
    : pair.fdv
    ? `$${fmt(pair.fdv)} *(FDV)*`
    : 'N/A';

  const vol5m  = `$${fmt(volume.m5)}`;
  const buys   = txns5m.buys  ?? 'N/A';
  const sells  = txns5m.sells ?? 'N/A';
  const dexUrl = `https://dexscreener.com/solana/${pairAddress}`;

  const safeName   = name.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
  const safeSymbol = symbol.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');

  // ── RugScan score line ────────────────────────────────────────
  const rugLine = rugScore !== null
    ? `\n🛡️ RugScan Score: *${rugScore}/100*`
    : '';

  // ── LP Burn line ──────────────────────────────────────────────
  let lpLine = '';
  if (lpBurn) {
    if (lpBurn.burned_pct !== null) {
      const burnedStr = `🔥 ${fmt(lpBurn.burned_pct, 1)}% burned`;
      const lockedStr = lpBurn.locked_pct ? ` | 🔒 ${fmt(lpBurn.locked_pct, 1)}% locked` : '';
      const lockerStr = lpBurn.locker     ? ` (${lpBurn.locker})`                         : '';
      lpLine = `\n${burnedStr}${lockedStr}${lockerStr}`;
    } else {
      lpLine = `\n⚠️ LP burn unverified`;
    }
  }

  return (
    `🚀 *New Solana Token Detected*\n\n` +
    `🪙 *${safeName}* (${safeSymbol})\n` +
    `📊 Pair:   \`${pairAddress}\`\n` +
    `🔑 Token:  \`${tokenAddress}\`\n\n` +
    `💧 Liquidity:         *${liqUsd}*\n` +
    `📈 Market Cap / FDV:  *${mcap}*\n` +
    `⚡ 5m Volume:          *${vol5m}*\n` +
    `🔁 Buys / Sells (5m): *${buys} / ${sells}*` +
    rugLine +
    lpLine +
    `\n\n🔗 [View on DexScreener](${dexUrl})`
  );
}

/**
 * Send a formatted Telegram alert for a pair.
 * @param {object}      pair     - DexScreener pair object
 * @param {number|null} rugScore - 0–100 score from rugscan
 * @param {{ burned_pct: number|null, locked_pct: number|null, locker: string|null } | null} lpBurn
 * @returns {Promise<void>}
 */
async function sendAlert(pair, rugScore = null, lpBurn = null) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('[Telegram] ⚠️  BOT_TOKEN or CHAT_ID not set — alert skipped.');
    return;
  }

  const text = buildMessage(pair, rugScore, lpBurn);
  const url  = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;

  try {
    await axios.post(url, {
      chat_id:                  CHAT_ID,
      text,
      parse_mode:               'Markdown',
      disable_web_page_preview: false,
    });
    console.log(
      `[Telegram] ✅ Alert sent — ${pair.baseToken?.symbol ?? '?'} | ${pair.pairAddress}`
    );
  } catch (err) {
    const desc = err.response?.data?.description ?? err.message;
    console.error(`[Telegram] ❌ Failed to send alert: ${desc}`);
  }
}

module.exports = { sendAlert, buildMessage };
