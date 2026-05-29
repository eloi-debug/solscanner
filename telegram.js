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
 * Escape special characters for Telegram legacy Markdown parse mode.
 * Legacy Markdown treats _ * ` [ as entity delimiters; backslash-escape them
 * so that user-derived strings (enum values, detail text, labels) don't break
 * message parsing with "can't parse entities" errors.
 */
function escapeMd(s) {
  return String(s ?? '').replace(/([_*\[\]\\`])/g, '\\$1');
}

/**
 * Humanize an enum-like value (e.g. TEMPORAL_ONLY → "TEMPORAL ONLY") so it can
 * be wrapped in Markdown italic/bold safely.
 */
function humanizeEnum(s) {
  return String(s ?? '').replace(/_/g, ' ');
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
    volume_authenticity: '🤖',
    bundle_coordination: '🧬',
  };
  return icons[id] || '🔹';
}

/**
 * Map a volume-authenticity payload into a synthetic "check" row that drops
 * cleanly into the existing 1-line-per-check format. The detail string is
 * tailored to read like the other rows (concise, action-oriented).
 *
 * Returns null when the payload is missing or unavailable so we can omit
 * the row entirely — same convention used elsewhere.
 */
function volumeAuthenticityCheckRow(va) {
  if (!va || va.ok !== true || va.score == null) return null;
  const band = va.band || 'unknown';
  const status =
    band === 'organic'      ? 'pass' :
    band === 'suspicious'   ? 'warn' :
    band === 'likely_wash'  ? 'fail' : 'unknown';
  const score      = Math.round(Number(va.score));
  const confidence = va.confidence === 'high' ? 'High Confidence'
                   : va.confidence === 'low'  ? 'Low Confidence'
                   : 'Unavailable';
  const inspected  = va.sample?.swaps_inspected ?? 0;
  const signers    = va.sample?.unique_signers ?? 0;
  const detail =
    `${score}/100: ${confidence}, ${inspected} swaps, ${signers} unique signers`;
  return {
    id: 'volume_authenticity',
    label: 'Volume Authenticity',
    status,
    detail,
  };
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
    const label  = escapeMd(c.label || c.id);
    const detail = c.detail ? ` — _${escapeMd(c.detail)}_` : '';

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
 * Build the standalone "Vol. Authenticity Analysis" section that mirrors
 * the BRI block: a status header followed by one line per sub-score.
 *
 * Layout matches the user-supplied sample exactly:
 *   🤖 *Vol. Authenticity Analysis*
 *    ├─ Status: 🟡 *SUSPICIOUS*
 *    ├─ Tx-size dispersion: 26
 *    ├─ Wallet concentration: 0
 *    ├─ Buy/sell symmetry: 94
 *    ├─ Volume / liquidity: 69
 *    └─ Time clustering: 80
 *
 * Skipped sub-scores render as `n/a` so the structure stays stable.
 */
function buildVolumeAuthenticitySection(va) {
  if (!va || va.ok !== true || va.score == null) return '';

  const band = va.band || 'unknown';
  const bandEmoji =
    band === 'organic'     ? '🟢' :
    band === 'suspicious'  ? '🟡' :
    band === 'likely_wash' ? '🔴' : '⚪';
  const bandText =
    band === 'organic'     ? 'ORGANIC' :
    band === 'suspicious'  ? 'SUSPICIOUS' :
    band === 'likely_wash' ? 'LIKELY WASH' : 'UNAVAILABLE';

  // Pretty labels for each sub-score — must match the backend keys exactly.
  const SUB_LABEL = {
    tx_size_dispersion:     'Tx-size dispersion',
    wallet_concentration:   'Wallet concentration',
    buy_sell_symmetry:      'Buy/sell symmetry',
    volume_liquidity_ratio: 'Volume / liquidity',
    time_clustering:        'Time clustering',
  };
  // Display order matches the user-supplied sample.
  const ORDER = [
    'tx_size_dispersion',
    'wallet_concentration',
    'buy_sell_symmetry',
    'volume_liquidity_ratio',
    'time_clustering',
  ];

  const subMap = {};
  for (const s of va.sub_scores || []) subMap[s.name] = s;

  // Per-sub-score band emoji trailing the value, for fast digestion:
  //   0–30   organic       → 🍀
  //   31–69  suspicious    → 🍋
  //   70–100 likely wash   → 🚩
  const subBandEmoji = (n) => (n <= 30 ? '🍀' : n <= 69 ? '🍋' : '🚩');

  const subLines = ORDER.map((key, i) => {
    const branch = i === ORDER.length - 1 ? '└─' : '├─';
    const sub = subMap[key];
    const label = SUB_LABEL[key] || key;
    if (!sub || sub.skipped || sub.score == null) {
      return ` ${branch} ${label}: *n/a*`;
    }
    const n = Math.round(Number(sub.score));
    return ` ${branch} ${label}: *${n}* ${subBandEmoji(n)}`;
  });

  const headerStatus = ` ├─ Status: ${bandEmoji} *${bandText}*`;

  return (
    `\n\n🤖 *Vol. Authenticity Analysis*\n` +
    `${headerStatus}\n` +
    `${subLines.join('\n')}`
  );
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
  const topType = top ? humanizeEnum(top.type) : '';
  const topLine = top
    ? `\n └─ Top: ${tierEmoji(top.tier)} *${fmt(top.bri, 0)}% BRI* · ${top.wallet_count ?? top.wallets?.length ?? '?'} wallets · _${escapeMd(topType)}_`
    : '';

  const statusText = humanizeEnum(status);

  return (
    `\n\n🧬 *Bundle Analysis (BRI)*\n` +
    ` ├─ Status: ${emoji} *${escapeMd(statusText)}*\n` +
    ` ├─ Risky Supply: *${risky}%*\n` +
    ` ├─ Clusters: *${total}* (${high} HIGH)\n` +
    ` ├─ Avg BRI: *${avg}%*` +
    topLine
  );
}

// ─── Bonding-Curve Velocity (F1 BCVS) ─────────────────────────────────────

/**
 * Render the ⚡ Bonding Curve Velocity section.
 *
 * Suppressed entirely (returns '') when:
 *   - bcvs is null/undefined
 *   - bcvs.enabled === false (feature toggle off in rugscan)
 *   - bcvs.skipped_reason is one of 'not_pumpfun' | 'disabled' | empty payload
 *
 * Otherwise renders a compact block with band emoji, time-to-grad,
 * step count, and applied score penalty.
 *
 * @param {object|null|undefined} bcvs - risk_modifiers.bcvs object from rugscan
 * @returns {string}
 */
function buildBcvsSection(bcvs) {
  if (!bcvs || typeof bcvs !== 'object') return '';
  if (bcvs.enabled === false) return '';

  const skipReason = bcvs.skipped_reason || '';
  if (skipReason === 'not_pumpfun' || skipReason === 'disabled') return '';

  // Suppress when there is essentially nothing to show.
  const band     = bcvs.band || '';
  const details  = bcvs.details || {};
  const ttg      = details.time_to_grad_s;
  const steps    = details.steps_to_grad;
  if (!band && ttg == null && steps == null && skipReason === '') return '';

  // Emoji + label per band.
  let emoji = '⚪';
  let label = 'UNKNOWN';
  if (band === 'PASS')      { emoji = '🟢'; label = 'PASS'; }
  else if (band === 'WARN') { emoji = '🟡'; label = 'WARN'; }
  else if (band === 'FAIL') { emoji = '🔴'; label = 'FAIL'; }

  // Time-to-grad: render as "Xm Ys" or "Ys" when small.
  let ttgLine = '';
  if (typeof ttg === 'number' && isFinite(ttg) && ttg >= 0) {
    const total = Math.round(ttg);
    const m = Math.floor(total / 60);
    const s = total % 60;
    const human = m > 0 ? `${m}m ${s}s` : `${s}s`;
    ttgLine = `\n ├─ Time to graduation: *${human}*`;
  }

  // Steps line
  let stepsLine = '';
  if (typeof steps === 'number' && isFinite(steps) && steps >= 0) {
    stepsLine = `\n ├─ Buy steps:          *${steps}*`;
  }

  // Penalty (only show when non-zero)
  const penalty = Number(bcvs.penalty || 0);
  const penaltyLine = penalty > 0
    ? `\n └─ Score penalty: *-${penalty}*`
    : '\n └─ Score penalty: *0*';

  // If everything was skipped (no band, no metrics), show a single concise line.
  if (!band && !ttgLine && !stepsLine) {
    const reasonHuman = skipReason ? skipReason.replace(/_/g, ' ') : 'unavailable';
    return (
      `\n\n⚡ *Bonding Curve Velocity*\n` +
      ` └─ _Skipped: ${reasonHuman}_`
    );
  }

  return (
    `\n\n⚡ *Bonding Curve Velocity*\n` +
    ` ├─ Status: ${emoji} *${label}*` +
    ttgLine +
    stepsLine +
    penaltyLine
  );
}

// ─── Message builder ───────────────────────────────────────────────────────

/**
 * Build the Telegram message for a pair.
 * @param {object}      pair     - DexScreener pair object
 * @param {number|null} rugScore - 0–100 score from rugscan (null if unavailable)
 * @param {object[]|null} checks - Full checks array from rugscan response
 * @param {string|null}  rugLabel - 'Good' | 'Warning' | 'Danger'
 * @param {object|null}  riskModifiers - risk_modifiers object from rugscan (F1+)
 * @returns {string}
 */
function buildMessage(pair, rugScore = null, checks = null, rugLabel = null, bundles = null, volumeAuthenticity = null, riskModifiers = null) {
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
  // 24h volume is rendered as a continuation branch under the 5m line.
  // Render only when DexScreener actually provides h24 to keep the layout
  // tidy on brand-new pairs.
  const vol24Line =
    (volume?.h24 != null && !isNaN(Number(volume.h24)))
      ? `\n   └─ 24 hr Volume:   *$${fmt(volume.h24)}*`
      : '';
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

  // ── Checks breakdown. Inject volume-authenticity as a synthetic check row
  // before the bundle row so the order matches the user-supplied sample
  // (… honeypot → volume_authenticity → bundle_coordination).
  let mergedChecks = checks;
  const vaCheckRow = volumeAuthenticityCheckRow(volumeAuthenticity);
  if (vaCheckRow && Array.isArray(checks)) {
    const idx = checks.findIndex((c) => c.id === 'bundle_coordination');
    mergedChecks = idx >= 0
      ? [...checks.slice(0, idx), vaCheckRow, ...checks.slice(idx)]
      : [...checks, vaCheckRow];
  }

  const checksSection = buildChecksSection(mergedChecks);
  const volumeAuthSection = buildVolumeAuthenticitySection(volumeAuthenticity);
  const bundleSection = buildBundleSection(bundles);
  const bcvsSection = buildBcvsSection(riskModifiers && riskModifiers.bcvs);

  return (
    `🚀 *New Solana Token Detected*\n\n` +
    `🪙 *${safeName}* (${safeSymbol})\n` +
    `📊 Pair:   \`${pairAddress}\`\n` +
    `🔑 Token:  \`${tokenAddress}\`\n\n` +
    `💧 Liquidity:         *${liqUsd}*\n` +
    `📈 Market Cap / FDV:  *${mcap}*\n` +
    `⚡ 5m Volume:          *${vol5m}*` +
    vol24Line +
    `\n🔁 Buys / Sells (5m): *${buys} / ${sells}*` +
    rugScoreLine +
    checksSection +
    volumeAuthSection +
    bundleSection +
    bcvsSection +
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
 * @param {object|null}  riskModifiers - risk_modifiers object from rugscan (F1+)
 * @returns {Promise<void>}
 */
async function sendAlert(pair, rugScore = null, checks = null, rugLabel = null, bundles = null, volumeAuthenticity = null, riskModifiers = null) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('[Telegram] ⚠️  BOT_TOKEN or CHAT_ID not set — alert skipped.');
    return;
  }

  const text = buildMessage(pair, rugScore, checks, rugLabel, bundles, volumeAuthenticity, riskModifiers);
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

    // If Telegram rejected the message due to a Markdown parse error,
    // retry once as plain text so the alert still gets through.
    if (typeof desc === 'string' && /can't parse entities/i.test(desc)) {
      console.warn(`[Telegram] ⚠️  Markdown parse failed (${desc}). Retrying as plain text…`);
      try {
        await axios.post(url, {
          chat_id:                  CHAT_ID,
          text,
          disable_web_page_preview: false,
        });
        console.log(`[Telegram] ✅ Alert sent (plain text fallback) — ${pair.baseToken?.symbol ?? '?'} | ${pair.pairAddress}`);
        return;
      } catch (retryErr) {
        const retryDesc = retryErr.response?.data?.description ?? retryErr.message;
        console.error(`[Telegram] ❌ Plain-text retry also failed: ${retryDesc}`);
        return;
      }
    }

    console.error(`[Telegram] ❌ Failed to send alert: ${desc}`);
  }
}

module.exports = { sendAlert, buildMessage };
