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

  // Case-insensitive on band so we tolerate either UPPERCASE (canonical) or
  // lowercase (older BCVS payloads pre-fix). Keep canonical UPPER for display.
  const band     = String(bcvs.band || '').toUpperCase();
  const details  = bcvs.details || {};
  // Field-name compat: F1 originally exposed `time_to_grad_seconds`; the
  // alias `time_to_grad_s` was added later. Read both so the line renders
  // regardless of which rugscan version produced the payload.
  const ttg      = details.time_to_grad_s ?? details.time_to_grad_seconds;
  const steps    = details.steps_to_grad;
  const truncated = details.steps_truncated === true;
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

  // Curve-events line. The previous label was "Buy steps" which was
  // misleading — the underlying number is the total signature count on the
  // Pump.fun bonding-curve PDA (creates + buys + sells + migration), and it
  // is capped at MAX_SIGS=1000 in the service. We now (a) relabel to "Curve
  // events" so it matches the actual semantics and (b) append a "+"
  // indicator when the count was truncated so 1000 doesn't look like a
  // suspicious round number every time.
  let stepsLine = '';
  if (typeof steps === 'number' && isFinite(steps) && steps >= 0) {
    const display = truncated ? `${steps}+` : `${steps}`;
    stepsLine = `\n ├─ Curve events:       *${display}*`;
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

// ─── Creator-Eligibility / Bad-Reputation (F2 CEBER) ────────────────────

/**
 * Render the 👤 Creator Eligibility (CEBER) section.
 *
 * The rugscan service returns:
 *   { enabled, ok, band: 'PASS'|'WARN'|'FAIL'|null, penalty, skipped_reason,
 *     details: { overlap_pct, overlap_count, buyers_sampled,
 *                rugged_cohorts_compared, matched_rugs[] } }
 *
 * Suppression rules:
 *   - Suppress only when payload missing or enabled=false.
 *   - skipped_reason === 'disabled'              → suppress (service off)
 *   - skipped_reason === 'insufficient_history'  → render a visible
 *     cold-start line so the user knows CEBER is running but still
 *     accumulating rugged-cohort history.
 */
function buildCeberSection(ceber) {
  if (!ceber || typeof ceber !== 'object') return '';
  if (ceber.enabled === false) return '';

  const skipReason = ceber.skipped_reason || '';
  if (skipReason === 'disabled') return '';

  // Cold-start: DB doesn't yet have enough rugged cohorts to compare against.
  // Surface this explicitly so the user sees CEBER is wired and running.
  if (skipReason === 'insufficient_history') {
    const details = ceber.details || {};
    const cohorts = details.rugged_cohorts_compared;
    const learnedLine = cohorts != null
      ? ` └─ _Building history — ${cohorts} rugged cohorts learned so far_`
      : ` └─ _Building history — cold start_`;
    return (
      `\n\n👤 *Creator Eligibility (CEBER)*\n` +
      learnedLine
    );
  }

  const band    = String(ceber.band || '').toUpperCase();
  const details = ceber.details || {};
  const overlapPct   = details.overlap_pct;
  const overlapCount = details.overlap_count;
  const buyersSamp   = details.buyers_sampled;
  const cohorts      = details.rugged_cohorts_compared;
  const matched      = Array.isArray(details.matched_rugs) ? details.matched_rugs : [];
  const penalty      = Number(ceber.penalty || 0);

  // Nothing useful to show.
  if (!band && overlapPct == null && overlapCount == null && !skipReason) return '';

  // Skipped path (e.g. no_buyers_found) — single-line summary.
  if (skipReason && overlapPct == null) {
    return (
      `\n\n👤 *Creator Eligibility (CEBER)*\n` +
      ` └─ _Skipped: ${skipReason.replace(/_/g, ' ')}_`
    );
  }

  let emoji = '⚪';
  let label = 'UNKNOWN';
  if (band === 'PASS')      { emoji = '🟢'; label = 'PASS'; }
  else if (band === 'WARN') { emoji = '🟡'; label = 'WARN'; }
  else if (band === 'FAIL') { emoji = '🔴'; label = 'FAIL'; }

  const overlapLine =
    overlapPct != null
      ? `\n ├─ Rugged-buyer overlap: *${fmt(overlapPct, 1)}%* (${overlapCount ?? 0} wallets)`
      : '';
  const sampleLine =
    buyersSamp != null && cohorts != null
      ? `\n ├─ Sample: *${buyersSamp}* buyers vs *${cohorts}* rugged cohorts`
      : '';
  // Truncate the matched-rugs preview to keep the message compact.
  const matchedLine =
    matched.length > 0
      ? `\n ├─ Matches: _${matched.slice(0, 3).map((m) => escapeMd(String(m).slice(0, 8) + '…')).join(', ')}_`
      : '';
  const penaltyLine =
    penalty > 0
      ? `\n └─ Score penalty: *-${penalty}*`
      : `\n └─ Score penalty: *0*`;

  return (
    `\n\n👤 *Creator Eligibility (CEBER)*\n` +
    ` ├─ Status: ${emoji} *${label}*` +
    overlapLine +
    sampleLine +
    matchedLine +
    penaltyLine
  );
}

// ─── MEV Sandwich Intensity Score (F4 MSIS) ────────────────────────

/**
 * Render the 🎯 MEV Sandwich Intensity (MSIS) section.
 *
 * Per the F4 spec, MSIS detects sandwich-attack triplets on the pool:
 * a buy by attacker A, an intermediate victim buy by a different wallet,
 * and a sell by attacker A — all within the same slot window.
 *
 * The rugscan service returns:
 *   { enabled, ok, band: 'PASS'|'WARN'|'FAIL'|null, penalty, skipped_reason,
 *     details: { incidents, txs_inspected, attacker_wallets[], sample_incident,
 *                sandwiched_volume_pct? } }
 *
 * Note: `sandwiched_volume_pct` is added by the rugscan PR that
 * realigns the metric to spec (≥40 FAIL / 15–39 WARN / <15 PASS).
 * Until that lands the renderer falls back to `incidents` so existing
 * alerts keep working.
 *
 * Suppress when payload missing, disabled, or no data at all.
 */
function buildMsisSection(msis) {
  if (!msis || typeof msis !== 'object') return '';
  if (msis.enabled === false) return '';

  const skipReason = msis.skipped_reason || '';
  if (skipReason === 'disabled') return '';

  const band    = String(msis.band || '').toUpperCase();
  const details = msis.details || {};
  const incidents     = details.incidents;
  const txsInspected  = details.txs_inspected;
  const attackers     = Array.isArray(details.attacker_wallets) ? details.attacker_wallets : [];
  const sample        = details.sample_incident;
  const sandwichedPct = details.sandwiched_volume_pct;
  const penalty       = Number(msis.penalty || 0);

  if (!band && incidents == null && sandwichedPct == null && !skipReason) return '';

  if (skipReason && incidents == null && sandwichedPct == null) {
    return (
      `\n\n🎯 *MEV Sandwich Intensity (MSIS)*\n` +
      ` └─ _Skipped: ${skipReason.replace(/_/g, ' ')}_`
    );
  }

  let emoji = '⚪';
  let label = 'UNKNOWN';
  if (band === 'PASS')      { emoji = '🟢'; label = 'PASS'; }
  else if (band === 'WARN') { emoji = '🟡'; label = 'WARN'; }
  else if (band === 'FAIL') { emoji = '🔴'; label = 'FAIL'; }

  // Prefer the spec-aligned sandwich-volume-percentage line when present.
  // Fall back to the count-based line so existing rugscan responses still
  // render until the spec-alignment PR ships.
  const volumePctLine =
    sandwichedPct != null
      ? `\n ├─ Sandwiched volume: *${fmt(sandwichedPct, 1)}%* across *${txsInspected ?? '?'}* txs`
      : '';
  const incidentsLine =
    sandwichedPct == null && incidents != null
      ? `\n ├─ Sandwich triplets: *${incidents}* in *${txsInspected ?? '?'}* txs`
      : '';
  const attackersLine =
    attackers.length > 0
      ? `\n ├─ Attacker wallets: *${attackers.length}* (e.g. _${escapeMd(String(attackers[0]).slice(0, 8) + '…')}_)`
      : '';
  const sampleLine =
    sample && typeof sample === 'object' && sample.slot
      ? `\n ├─ Sample slot: \`${sample.slot}\``
      : '';
  const penaltyLine =
    penalty > 0
      ? `\n └─ Score penalty: *-${penalty}*`
      : `\n └─ Score penalty: *0*`;

  return (
    `\n\n🎯 *MEV Sandwich Intensity (MSIS)*\n` +
    ` ├─ Status: ${emoji} *${label}*` +
    volumePctLine +
    incidentsLine +
    attackersLine +
    sampleLine +
    penaltyLine
  );
}

// ─── Copycat Mint Similarity Score (F3 CMSS) ───────────────────────

/**
 * Render the 🪞 Copycat Check (CMSS) section.
 *
 * CMSS is a *pre-alert filter* — copycat tokens are dropped before the
 * alert is even built. Tokens that DO alert by definition passed the
 * copycat check, so this renderer exists to give the user a visible
 * "filter ran and passed" line on every alert when CMSS_ENABLED=true.
 *
 * Expected input shape (from copycat.checkCopycat):
 *   { ok, band: 'PASS'|'FAIL'|'SKIPPED', reason, details }
 *
 * Render rules:
 *   - missing/null  → suppress (CMSS disabled or wasn't run)
 *   - band==='SKIPPED' (e.g. CMSS_ENABLED=false) → suppress
 *   - band==='PASS' → render a single-line green PASS
 *   - band==='FAIL' → render but note this is unexpected (FAILs are
 *     filtered out before sendAlert; included for completeness)
 */
function buildCmssSection(cmss) {
  if (!cmss || typeof cmss !== 'object') return '';

  const band = String(cmss.band || '').toUpperCase();
  if (band === 'SKIPPED' || band === '') return '';

  if (band === 'PASS') {
    return (
      `\n\n🪞 *Copycat Check (CMSS)*\n` +
      ` └─ Status: 🟢 *PASS* — name distinct from trending & recent alerts`
    );
  }

  if (band === 'FAIL') {
    const matched = cmss.details && cmss.details.matched;
    const matchedLabel = matched
      ? (matched.name || matched.symbol || 'unknown')
      : 'unknown';
    return (
      `\n\n🪞 *Copycat Check (CMSS)*\n` +
      ` └─ Status: 🔴 *FAIL* — close match to _${escapeMd(String(matchedLabel).slice(0, 24))}_`
    );
  }

  return '';
}

// ─── Message builder ───────────────────────────────────────────────────────

/**
 * Build the Telegram message for a pair.
 * @param {object}      pair     - DexScreener pair object
 * @param {number|null} rugScore - 0–100 score from rugscan (null if unavailable)
 * @param {object[]|null} checks - Full checks array from rugscan response
 * @param {string|null}  rugLabel - 'Good' | 'Warning' | 'Danger'
 * @param {object|null}  riskModifiers - risk_modifiers object from rugscan (F1+)
 * @param {object|null}  cmss - F3 copycat check result from copycat.checkCopycat
 * @returns {string}
 */
function buildMessage(pair, rugScore = null, checks = null, rugLabel = null, bundles = null, volumeAuthenticity = null, riskModifiers = null, cmss = null) {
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
  // Risk modifiers (F1–F4). Each renderer suppresses its block when the
  // service is disabled or has nothing meaningful to show.
  const bcvsSection  = buildBcvsSection(riskModifiers && riskModifiers.bcvs);
  const ceberSection = buildCeberSection(riskModifiers && riskModifiers.ceber);
  const msisSection  = buildMsisSection(riskModifiers && riskModifiers.msis);
  // F3 CMSS is a pre-alert filter — by the time we get here the token
  // passed. Render a visible PASS line so the user knows the filter ran.
  const cmssSection  = buildCmssSection(cmss);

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
    ceberSection +
    msisSection +
    cmssSection +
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
 * @param {object|null}  cmss - F3 copycat check result from copycat.checkCopycat
 * @returns {Promise<void>}
 */
async function sendAlert(pair, rugScore = null, checks = null, rugLabel = null, bundles = null, volumeAuthenticity = null, riskModifiers = null, cmss = null) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('[Telegram] ⚠️  BOT_TOKEN or CHAT_ID not set — alert skipped.');
    return;
  }

  const text = buildMessage(pair, rugScore, checks, rugLabel, bundles, volumeAuthenticity, riskModifiers, cmss);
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

/**
 * F12: send a plain-text operational warning (e.g. empty-feed alarm) to the
 * ops chat. Falls back to the main alert chat if TELEGRAM_OPS_CHAT_ID is unset.
 * Never throws — ops alerts must never take down the scanner.
 *
 * @param {string} message
 */
async function sendOpsAlert(message) {
  const opsChat = process.env.TELEGRAM_OPS_CHAT_ID || CHAT_ID;
  if (!BOT_TOKEN || !opsChat) {
    console.warn('[Telegram] ⚠️  BOT_TOKEN or ops CHAT_ID not set — ops alert skipped.');
    return;
  }
  try {
    await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      chat_id: opsChat,
      text:    `⚙️ *solscanner ops* — ${message}`,
      parse_mode: 'Markdown',
      disable_web_page_preview: true,
    });
    console.log(`[Telegram] ✅ Ops alert sent — ${message}`);
  } catch (err) {
    const desc = err.response?.data?.description ?? err.message;
    console.error(`[Telegram] ❌ Failed to send ops alert: ${desc}`);
  }
}

module.exports = {
  sendAlert,
  sendOpsAlert,
  buildMessage,
  // Exported for unit tests — each modifier renderer is independently testable.
  buildBcvsSection,
  buildCeberSection,
  buildMsisSection,
  buildCmssSection,
};
