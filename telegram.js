'use strict';

/**
 * telegram.js
 * Builds and sends formatted Telegram alert messages.
 */

const axios = require('axios');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID   = process.env.TELEGRAM_CHAT_ID;

// ─── Formatting helpers ─────────────────────────────────────────────────

/**
 * Format a number with commas and fixed decimal places.
 * Returns 'N/A' when the value is null or undefined.
 */
function fmt(value, decimals = 2) {
  if (value === undefined || value === null || isNaN(Number(value))) return 'N/A';
  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * Status emoji for a rugscan check status.
 * pass → ✅  warn → ⚠️  fail → ❌  unknown → ❓
 */
function statusEmoji(status) {
  switch (status) {
    case 'pass':    return '✅';
    case 'warn':    return '⚠️';
    case 'fail':    return '❌';
    default:        return '❓';
  }
}

/**
 * Icon for each check id to make the list scannable at a glance.
 */
function checkIcon(id) {
  const icons = {
    mint_authority:      '🎭',
    freeze_authority:    '🧊',
    metadata_immutable:  '📌',
    top_holders:         '👥',
    liquidity:           '💧',
    lp_burn:             '🔥',
    deployer_rep:        '🔎',
    honeypot:            '🍯',
    bundle_coordination: '🧬',
  };
  return icons[id] || '🔹';
}

/**
 * Build one line per rugscan check.
 * Format: <icon> <status emoji> <label> — <detail>
 */
function buildChecksSection(checks) {
  if (!checks || checks.length === 0) return '';

  const lines = checks.map((c) => {
    const icon   = checkIcon(c.id);
    const emoji  = statusEmoji(c.status);
    const label  = c.label || c.id;
    const detail = c.detail ? ` — _${c.detail}_` : '';

    // For LP burn specifically, append the percentage breakdown
    let lpExtra = '';
    if (c.id === 'lp_burn' && c.burned_pct != null) {
      const parts = [];
      parts.push(`🔥 ${fmt(c.burned_pct, 1)}% burned`);
      if (c.locked_pct) parts.push(`🔒 ${fmt(c.locked_pct, 1)}% locked${c.locker ? ` (${c.locker})` : ''}`);
      if (c.unlocked_pct) parts.push(`⚠️ ${fmt(c.unlocked_pct, 1)}% unlocked`);
      lpExtra = `\n    ${parts.join(' | ')}`;
    }

    return `${icon} ${emoji} *${label}*${detail}${lpExtra}`;
  });

  return `\n\n*🛡️ RugScan Checks*\n${lines.join('\n')}`;
}

/**
 * Build the BRI (Bundle Risk Index) section for the Telegram alert.
 * Accepts the `bundles` object from /api/bundles/{mint}.
 */
function buildBundleSection(bundles) {
  if (!bundles || !bundles.total_clusters) return '';

  const statusEmoji = {
    HYBRID_STRONG: '⚡',
    HYBRID_WEAK:   '🔄',
    TEMPORAL_ONLY: '⏱️',
    FUNDING_ONLY:  '💰',
    COORDINATION_LOW_IMPACT: '🟢',
    UNCOORDINATED: '✅',
  };

  const tierEmoji = (tier) => ({
    VERY_HIGH: '🔴',
    HIGH:      '🟠',
    MEDIUM:    '🟡',
    LOW:       '🟢',
  }[tier] || '⚪');

  const status = bundles.status || 'UNCOORDINATED';
  const emoji  = statusEmoji[status] || '🧬';
  const risky  = fmt(bundles.risky_supply_pct, 2);
  const total  = bundles.total_clusters ?? 0;
  const high   = bundles.high_clusters ?? 0;
  const avg    = fmt(bundles.avg_bri, 0);

  const top = (bundles.clusters || [])[0];
  const topLine = top
    ? `\n └─ Top: ${tierEmoji(top.tier)} *${fmt(top.bri, 0)}% BRI* · ${top.wallet_count ?? top.wallets?.length ?? '?'} wallets · _${top.type}_`
    : '';

  return (
    `\n\n🧬 *Bundle Analysis (BRI)*\n` +
    ` ├─ Status: ${emoji} *${status.replace(/_/g, ' ')}*\n` +
    ` ├─ Risky Supply: *${risky}%*\n` +
    ` ├─ Clusters: *${total}* (${high} HIGH)\n` +
    ` ├─ Avg BRI: *${avg}%*` +
    topLine
  );
}

// ─── Message builder ───────────────────────────────────────────────────────

/**
 * Build the Telegram message for a pair.
 * @param {object}      pair     - DexScreener pair object
 * @param {number|null} rugScore - 0–100 score from rugscan (null if unavailable)
 * @param {object[]|null} checks - Full checks array from rugscan response
 * @param {string|null}  rugLabel - 'Good' | 'Warning' | 'Danger'
 * @returns {string}
 */
function buildMessage(pair, rugScore = null, checks = null, rugLabel = null, bundles = null) {
  const base      = pair.baseToken  || {};
  const liquidity = pair.liquidity  || {};
  const volume    = pair.volume     || {};
  const txns5m    = pair.txns?.m5   || {};

  const name         = base.name    || 'Unknown';
  const symbol       = base.symbol  || '?';
  const pairAddress  = pair.pairAddress || 'N/A';
  const tokenAddress = base.address     || 'N/A';

  const liqUsd = `$${fmt(liquidity.usd)}`;
  const mcap   = pair.marketCap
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

  // ── RugScan score line
  const labelEmoji = rugLabel === 'Good' ? '🟢' : rugLabel === 'Warning' ? '🟡' : rugLabel === 'Danger' ? '🔴' : '';
  const rugScoreLine = rugScore !== null
    ? `\n\n🛡️ *RugScan Score: ${rugScore}/100* ${labelEmoji}`
    : '';

  // ── Checks breakdown
  const checksSection = buildChecksSection(checks);
  const bundleSection = buildBundleSection(bundles);

  return (
    `🚀 *New Solana Token Detected*\n\n` +
    `🪙 *${safeName}* (${safeSymbol})\n` +
    `📊 Pair:   \`${pairAddress}\`\n` +
    `🔑 Token:  \`${tokenAddress}\`\n\n` +
    `💧 Liquidity:         *${liqUsd}*\n` +
    `📈 Market Cap / FDV:  *${mcap}*\n` +
    `⚡ 5m Volume:          *${vol5m}*\n` +
    `🔁 Buys / Sells (5m): *${buys} / ${sells}*` +
    rugScoreLine +
    checksSection +
    bundleSection +
    `\n\n🔗 [View on DexScreener](${dexUrl})`
  );
}

// ─── Send ─────────────────────────────────────────────────────────────────────

/**
 * Send a formatted Telegram alert for a pair.
 * @param {object}      pair     - DexScreener pair object
 * @param {number|null} rugScore - 0–100 score from rugscan
 * @param {object[]|null} checks - Full checks array from rugscan response
 * @param {string|null}  rugLabel
 * @returns {Promise<void>}
 */
async function sendAlert(pair, rugScore = null, checks = null, rugLabel = null, bundles = null) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('[Telegram] ⚠️  BOT_TOKEN or CHAT_ID not set — alert skipped.');
    return;
  }

  const text = buildMessage(pair, rugScore, checks, rugLabel, bundles);
  const url  = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;

  try {
    await axios.post(url, {
      chat_id:                  CHAT_ID,
      text,
      parse_mode:               'Markdown',
      disable_web_page_preview: false,
    });
    console.log(`[Telegram] ✅ Alert sent — ${pair.baseToken?.symbol ?? '?'} | ${pair.pairAddress}`);
  } catch (err) {
    const desc = err.response?.data?.description ?? err.message;
    console.error(`[Telegram] ❌ Failed to send alert: ${desc}`);
  }
}

module.exports = { sendAlert, buildMessage };
