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
 * Uses Markdown (V1) compatible with Telegram's parse_mode: 'Markdown'.
 * @param {object} pair - DexScreener pair object
 * @returns {string}
 */
function buildMessage(pair) {
  const base        = pair.baseToken  || {};
  const liquidity   = pair.liquidity  || {};
  const volume      = pair.volume     || {};
  const txns5m      = pair.txns?.m5   || {};

  const name         = base.name    || 'Unknown';
  const symbol       = base.symbol  || '?';
  const pairAddress  = pair.pairAddress    || 'N/A';
  const tokenAddress = base.address        || 'N/A';

  const liqUsd = `$${fmt(liquidity.usd)}`;

  // Prefer marketCap, fall back to FDV
  const mcap = pair.marketCap
    ? `$${fmt(pair.marketCap)}`
    : pair.fdv
    ? `$${fmt(pair.fdv)} *(FDV)*`
    : 'N/A';

  const vol5m  = `$${fmt(volume.m5)}`;
  const buys   = txns5m.buys  ?? 'N/A';
  const sells  = txns5m.sells ?? 'N/A';
  const dexUrl = `https://dexscreener.com/solana/${pairAddress}`;

  // Escape special Markdown characters in user-supplied strings
  const safeName   = name.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
  const safeSymbol = symbol.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');

  return (
    `🚀 *New Solana Token Detected*\n\n` +
    `🪙 *${safeName}* (${safeSymbol})\n` +
    `📊 Pair:   \`${pairAddress}\`\n` +
    `🔑 Token:  \`${tokenAddress}\`\n\n` +
    `💧 Liquidity:       *${liqUsd}*\n` +
    `📈 Market Cap / FDV: *${mcap}*\n` +
    `⚡ 5m Volume:        *${vol5m}*\n` +
    `🔁 Buys / Sells (5m): *${buys} / ${sells}*\n\n` +
    `🔗 [View on DexScreener](${dexUrl})`
  );
}

/**
 * Send a formatted Telegram alert for a pair.
 * Silently skips if credentials are not configured.
 * @param {object} pair - DexScreener pair object
 * @returns {Promise<void>}
 */
async function sendAlert(pair) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('[Telegram] ⚠️  BOT_TOKEN or CHAT_ID not set — alert skipped.');
    return;
  }

  const text = buildMessage(pair);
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
