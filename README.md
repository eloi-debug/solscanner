# solscanner

A Node.js service that polls DexScreener for newly-listed Solana token pairs,
filters them by liquidity / volume / age / tx-count, calls the **rugscan**
backend for a full risk scan, optionally records the alert into the
**scanners/digest** SQLite database, and fires a single formatted Telegram
alert per pair.

```
                      ┌──────────────────────────────────────────┐
   DexScreener  ────▶ │  solscanner (this repo)                  │ ────▶ Telegram
                      │   index.js → scanner.js → filters.js     │
                      │                ├─ rugscan POST           │
                      │                ├─ digestRecorder (opt)   │
                      │                └─ telegram.js            │
                      └──────────────────────────────────────────┘
                                       │
                                       │ optional: DIGEST_RECORDER_PATH
                                       ▼
                              scanners/digest/data/digest.db
                              (drives 4 PM daily report)
```

This README replaces the original MVP doc (which still referred to a
`checkRug()` placeholder). The placeholder is long gone — solscanner now talks
to a real rugscan backend.

---

## Table of contents

1. [What's in the repo](#whats-in-the-repo)
2. [Data flow per scan tick](#data-flow-per-scan-tick)
3. [Environment variables](#environment-variables)
4. [Telegram alert format](#telegram-alert-format)
5. [Common tasks (cookbook)](#common-tasks-cookbook)
6. [Cross-repo wiring](#cross-repo-wiring)
7. [Deploy (VM)](#deploy-vm)
8. [Rules of engagement (for agents)](#rules-of-engagement-for-agents)
9. [Common pitfalls](#common-pitfalls)

---

## What's in the repo

```
solscanner/
├── README.md            ← you are here
├── package.json         deps: axios, dotenv
├── index.js             Entry point. Loads .env, prints config, schedules
│                         runSafeScan() every POLL_INTERVAL_SECONDS.
├── scanner.js           One scan tick:
│                          1. fetch DexScreener
│                          2. filter pairs (filters.js)
│                          3. call rugscan POST /api/scan/bundles
│                          4. recordAlert(...) into digest (if configured)
│                          5. sendAlert(...) via telegram.js
│                          6. markAlerted(pair) in storage.js
├── filters.js           Pure filter functions: isFreshPair, hasLiquidity,
│                         hasVolume, hasTxActivity. Defaults live here.
├── telegram.js          Message builder + Telegram Bot API sender.
│                         Formats 24h volume, Volume Authenticity sub-scores
│                         with band emojis, and each rugscan check line.
├── digestRecorder.js    Optional bridge to scanners/digest. Loads the
│                         recorder module from DIGEST_RECORDER_PATH at runtime;
│                         silent no-op if the env var is unset or the path
│                         doesn't resolve. Sync, never throws.
├── storage.js           In-memory Set + JSON file (.alerted-pairs.json)
│                         to prevent duplicate alerts across restarts.
├── copycat.js           F3 CMSS — string-distance copycat filter + cached
│                         DexScreener boosts list. Pre-alert gate when
│                         CMSS_ENABLED=true. See "F3 CMSS" section below.
├── alertHistory.js      JSON-backed name/symbol history of past alerts,
│                         used by copycat.js. Self-prunes at 7 days / 500 max.
├── copycat.test.js      `node --test copycat.test.js` — 17 tests.
├── .alerted-pairs.json  Persistent dedupe set (gitignored).
└── .alert-history.json  Alert name/symbol history for CMSS (gitignored).
```

---

## Data flow per scan tick

```
runSafeScan() in scanner.js
│
├─ axios.get(DEXSCREENER_PROFILES)         ← newly listed Solana pairs
│
├─ for each pair:
│    ├─ if hasAlerted(pair.pairAddress)   → skip
│    ├─ if !isFreshPair(pair)             → skip   (age > MAX_PAIR_AGE_MINUTES)
│    ├─ if !hasLiquidity(pair)            → skip   (< MIN_LIQUIDITY_USD)
│    ├─ if !hasVolume(pair)               → skip   (5m vol < MIN_VOLUME_5M)
│    ├─ if !hasTxActivity(pair)           → skip   (5m tx count < MIN_TX_COUNT_5M)
│    ├─ if CMSS_ENABLED && copycat FAIL   → skip   (mimics trending or recent alert)
│    │
│    ├─ rug = await scanWithRugScan(mint)             ← POST /api/scan/bundles
│    │        returns { safe, score, label, flags, checks, bundles, volumeAuthenticity }
│    │
│    ├─ if !rug.safe                       → skip + log flags
│    │
│    ├─ recordAlert({ pair, rug.bundles, rug.volumeAuthenticity, … })  ← optional
│    ├─ await sendAlert(pair, rug.score, rug.checks, rug.label, rug.bundles, rug.volumeAuthenticity)
│    └─ markAlerted(pair.pairAddress)
│
└─ sleep POLL_INTERVAL_SECONDS, repeat
```

Key behaviour:

- **One alert per `pairAddress`, within the dedup window.** The dedupe set is
  persisted to `.alerted-pairs.json` and pruned after `DEDUP_WINDOW_HOURS`
  (default 24 h, never below `MAX_PAIR_AGE_MINUTES`). A pair older than the
  freshness window can never re-enter the new-pair filter, so it's safe to
  drop from dedup memory. Delete the file to "forget" everything.
- **rugscan unreachable ≠ alert, but ≠ blacklist either.** If the rugscan call
  fails *definitively* (a real score below `SAFE_SCORE_THRESHOLD`, or a
  `Danger` label), the pair is marked unsafe and never re-checked. If the call
  fails *transiently* (unreachable / timeout / empty response — no score at
  all), the pair is **not** blacklisted and stays eligible for re-scan on the
  next tick while it is still fresh (F4). This keeps low-signal noise out of
  Telegram without silently dropping genuinely-safe early tokens.
- **digestRecorder is best-effort.** If `DIGEST_RECORDER_PATH` is unset, the
  bridge prints one log line on boot and stays a no-op. The main alert flow
  is unaffected.

---

## Environment variables

Live in `.env` (gitignored). Copy `.env.example` to start.

| Variable                  | Default                         | Purpose                                                                 |
| ------------------------- | ------------------------------- | ----------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN` **req** | —                            | Bot token for alerts                                                    |
| `TELEGRAM_CHAT_ID` **req**   | —                            | Destination chat ID (negative for groups, e.g. `-1001234567890`)        |
| `RUGSCAN_URL`             | `http://localhost:8000`         | rugscan FastAPI base URL. **In production set this to `:8001`.**        |
| `RUGSCAN_TIMEOUT_MS`      | `20000`                         | Per-scan rugscan timeout. A token un-scannable after this is treated as a **transient** failure (retried next tick), not blacklisted (F3/F4). |
| `SAFE_SCORE_THRESHOLD`    | `50`                            | Min rugscan score (0–100 scale) to count as "safe". A `Danger` label always fails (F11). |
| `POLL_INTERVAL_SECONDS`   | `60`                            | Time between DexScreener polls (seconds — there is **no** `POLL_INTERVAL_MS`) |
| `MAX_PAIR_AGE_MINUTES`    | `30`                            | Pair must be younger than this                                          |
| `MIN_LIQUIDITY_USD`       | `5000`                          | Pair liquidity floor in USD                                             |
| `MIN_VOLUME_5M`           | `500`                           | 5-minute volume floor in USD                                            |
| `MIN_TX_COUNT_5M`         | `10`                            | 5-minute (buys + sells) floor                                           |
| `DEDUP_WINDOW_HOURS`      | `24`                            | Dedup retention window; entries pruned after this (never below `MAX_PAIR_AGE_MINUTES`) (F10) |
| `PUMP_WS_ENABLED`         | `false`                         | B3 — push-based Pump.fun discovery via PumpPortal WS (`wss://pumpportal.fun/api/data`, free). DexScreener poll stays on as backfill. **High-rate firehose** (a new-token event per Pump.fun mint, dozens/sec) gated by the bounded queue below — keep off unless the limiter is tuned. |
| `PUMP_WS_MAX_CONCURRENCY` | `2`                             | B3 — max concurrent scans dispatched from the WS feed (concurrency cap on the bounded queue). |
| `PUMP_WS_QUEUE_MAX`       | `50`                            | B3 — max pending WS events buffered; the **oldest** excess are dropped when full (backpressure) so the listener can never outrun rugscan/DexScreener. |
| `TELEGRAM_OPS_CHAT_ID`    | _(falls back to `TELEGRAM_CHAT_ID`)_ | Chat for ops/heartbeat warnings (empty-feed alarm)                |
| `EMPTY_FEED_ALARM_TICKS`  | `5`                             | F12 — consecutive zero-candidate ticks (all sources) before one edge-triggered ops warning |
| `DIGEST_RECORDER_PATH`    | _(unset)_                       | Path to `scanners/digest/src/recorder` to enable digest logging. On the VM: `/home/agencyboldsights/scanners/digest/src/recorder` |
| `CMSS_ENABLED`            | `false`                         | F3 Copycat Mint Similarity Score — when `true`, filters out tokens whose name/symbol mimics a trending Solana token (DexScreener boosts) or one we recently alerted. **Pre-alert filter**: copycats never reach Telegram. |
| `CMSS_LEV_MAX`            | `2`                             | Max Levenshtein distance to flag as copycat                             |
| `CMSS_JW_MIN`             | `0.85`                          | Min Jaro-Winkler similarity to flag as copycat                          |
| `CMSS_MIN_NAME_LEN`       | `4`                             | Names shorter than this (after normalisation) are skipped to avoid false positives on generic 3-char tickers |
| `CMSS_TRENDING_TTL_MIN`   | `10`                            | TTL of the DexScreener boosts cache, in minutes                         |
| `CMSS_HISTORY_DAYS`       | `7`                             | How long alert-history entries are retained for copycat comparison      |
| `CMSS_HISTORY_MAX`        | `500`                           | Cap on alert-history entries (oldest pruned first)                      |

If `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` is missing, the process logs a
warning and continues — it just can't actually send.

---

## Telegram alert format

A single alert renders all rugscan checks in one block with status emojis. The
Volume Authenticity row shows the band emoji + sub-score breakdown:

```
🚀 *NEW PAIR*  TICKER / SOL
💧 Liquidity:   $12,400
📊 5m Volume:   $8,750  (buys 41 / sells 18)
   └─ 24 hr Volume:  $112,300
🏷  Address:    `7n8…abcd`
🔗 https://dexscreener.com/solana/<pair>

🛡 *RugScan:* 95 / 145  · *Good*

✅ 🎭 Mint Authority      · revoked
✅ 🧊 Freeze Authority    · revoked
✅ 👥 Top Holders         · top10 = 38%
✅ 💧 DEX Liquidity       · $12.4k
✅ 🤖 Volume Authenticity · 🟢 ORGANIC
       🍀 buy/sell symmetry     ·   8
       🍀 tx-size dispersion    ·  18
       🍋 wallet concentration  ·  44
       🍀 time clustering       ·  22
       🍀 vol/liquidity ratio   ·  29
✅ 🧬 Bundle / Coordination · 2 clusters, largest 4
✅ 🔥 LP Burn / Lock      · 100% burned
✅ 🍯 Honeypot            · sell quote OK
✅ 📌 Metadata Immutable   · ok
✅ 🔎 Deployer Rep         · clean
```

### Band-emoji legend

| Band         | Header colour | Sub-score emoji ranges                            |
| ------------ | ------------- | ------------------------------------------------- |
| `organic`    | 🟢            | sub-score 0-30 → 🍀                              |
| `suspicious` | 🟡            | sub-score 31-69 → 🍋                             |
| `likely_wash`| 🔴            | sub-score 70-100 → 🚩                            |
| `unknown` / unavailable | ⚪ | (skipped)                                       |

The "low / high" sub-score numbers come straight from the rugscan
`volume_authenticity.sub_scores[].score` field. **Lower is more organic.**

### Risk modifiers — Bonding Curve Velocity (F1 BCVS)

When rugscan has `BCVS_ENABLED=true` AND the token is a Pump.fun bonding-curve
mint, the alert appends a `⚡ Bonding Curve Velocity` block:

```
⚡ *Bonding Curve Velocity*
 ├─ Status: 🟢/🟡/🔴 *PASS/WARN/FAIL*
 ├─ Time to graduation: *Xm Ys*
 ├─ Buy steps:          *N*
 └─ Score penalty: *-15*
```

When rugscan returns BCVS as `enabled=false` or `skipped_reason=not_pumpfun`
(i.e. the token isn't a Pump.fun mint), this block is **completely
suppressed** — no spam, no "N/A" rows. Solscanner is forward-compatible: any
future modifier (CEBER, MSIS, …) rides on the same `risk_modifiers` envelope
but needs its own renderer in `telegram.js`.

### Copycat filter (F3 CMSS)

Unlike BCVS/CEBER/MSIS which only *adjust* the rugscan score, **CMSS is a
pre-alert filter** that runs inside `filters.js::applyFilters` (it's the
final check before rugscan is even contacted). A copycat pair is dropped
silently — it never reaches Telegram, never costs a rugscan call.

**What counts as a copycat:**

- Pair name/symbol is within `CMSS_LEV_MAX` (default 2) Levenshtein edits of
  a trending token, **OR**
- Jaro-Winkler similarity ≥ `CMSS_JW_MIN` (default 0.85) to a trending token
- Exact matches (after normalisation) are **not** flagged — legit re-listings
  of the same coin are allowed through
- Names shorter than `CMSS_MIN_NAME_LEN` (default 4 chars after normalising)
  are skipped so generic tickers like "SOL", "AI", "BTC" don't false-positive

**What "trending" means:**

1. DexScreener `/token-boosts/top/v1` (Solana entries only), hydrated for
   name+symbol via `/tokens/v1/solana/{...}`. Cached in-process for
   `CMSS_TRENDING_TTL_MIN` minutes (default 10). Soft-fails: keeps stale
   data if the refresh fetch errors.
2. Our own alerts in the last `CMSS_HISTORY_DAYS` days (default 7), stored in
   `.alert-history.json`. Capped at `CMSS_HISTORY_MAX` (default 500), oldest
   pruned first.

**Fail-open:** if `checkCopycat` throws for any reason, `applyFilters` logs a
warning and treats the pair as PASS — a DexScreener hiccup never blocks
legitimate alerts.

**Enable on the VM:**

```bash
echo 'CMSS_ENABLED=true' >> ~/solscanner/.env
sudo systemctl restart solscanner
sudo journalctl -u solscanner -f | grep CMSS
```

You'll see one of:
```
[CMSS] 🪞 Filtered copycat PEPA — matches trending token (vs "Pepe")
[CMSS] check errored, treating as PASS: <reason>
```

**Disable:**
```bash
sed -i '/^CMSS_ENABLED=/d' ~/solscanner/.env
sudo systemctl restart solscanner
```

---

## Common tasks (cookbook)

### 1. Run locally against a local rugscan

```bash
git clone <this-repo> && cd solscanner
cp .env.example .env       # fill in TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
# rugscan must be running on http://localhost:8001
echo 'RUGSCAN_URL=http://localhost:8001' >> .env
npm install
node index.js
```

You should see:

```
[Config] Poll interval:    60s
[Config] Max pair age:     30 min
[Config] Min liquidity:    $5,000
[Config] Min 5m volume:    $500
[Config] Min 5m tx count:  10
[Storage] Loaded N previously alerted pair(s).
[digestRecorder] DIGEST_RECORDER_PATH not set — digest logging disabled.
```

### 2. Loosen filters for testing

Lower the floors **temporarily** in `.env`, restart, and **revert before
merging**. Default values are tuned to keep Telegram quiet.

```bash
MIN_LIQUIDITY_USD=1000
MIN_VOLUME_5M=100
MIN_TX_COUNT_5M=3
```

### 3. Enable digest logging on the VM

```bash
echo 'DIGEST_RECORDER_PATH=/home/agencyboldsights/scanners/digest/src/recorder' >> .env
sudo systemctl restart solscanner
journalctl -u solscanner --since '1 min ago' | grep digestRecorder
# expect: [digestRecorder] loaded from /home/agencyboldsights/scanners/digest/src/recorder
```

### 4. Wipe the dedupe set (re-allow already-alerted pairs)

```bash
rm .alerted-pairs.json
# next tick rebuilds it from scratch
```

### 5. Add a new filter

1. Add a pure function to `filters.js` (e.g. `hasBuySellRatio(pair)`).
2. Export it. Pull it into `scanner.js` and call it after the existing filters.
3. **Do not** change the existing default thresholds — add a new env var with
   a conservative default that doesn't increase alert volume.

### 6. Change the alert text

Edit `telegram.js`. The message builder is the `buildMessage()` function near
the bottom of the file. The Telegram payload uses **legacy Markdown** parse
mode — every dynamic string must go through `escapeMd()` or you'll get
"can't parse entities" errors.

### 7. Read the last few alerts

The alerts themselves live in your Telegram channel. The dedupe set is
`.alerted-pairs.json`. For analytics, query the digest DB instead — see the
`scanners/digest/` README.

---

## Cross-repo wiring

```
DexScreener  ─▶ solscanner ─POST /api/scan/bundles─▶ rugscan
                    │
                    ├─ Telegram bot   (alerts channel)
                    │
                    └─ digestRecorder ─▶ scanners/digest/data/digest.db
                                          (drives 4 PM EOD report)
```

- **rugscan** must be reachable at `RUGSCAN_URL`. On the VM that's
  `http://127.0.0.1:8001`.
- **scanners/digest** is *optional*. solscanner does not require it to run —
  but if you want this chain's alerts to show up in the EOD digest you must
  set `DIGEST_RECORDER_PATH`.
- The base and bsc scanners (in the **scanners** repo) write to the **same**
  digest DB through their own dispatcher hooks. There is exactly one digest DB
  shared by all three chains.

---

## Deploy (VM)

> **Setting up a brand-new VM?** See [`GCP_VM_HOSTING.md`](./GCP_VM_HOSTING.md)
> for a complete A-to-Z guide: VM sizing, Node 20 install, cross-repo
> wiring with rugscan + scanners/digest, systemd unit, backups, and
> migration steps. The section below is the short-form day-to-day deploy
> recipe for the existing VM.

Production lives on the GCP VM `solana-scanner` as user `agencyboldsights`.

```bash
ssh agencyboldsights@solana-scanner
cd ~/solscanner
git pull
sudo systemctl restart solscanner
sudo journalctl -u solscanner -f --since '5 min ago'
```

- systemd unit: `/etc/systemd/system/solscanner.service`
- `.env` lives in the repo root, **not** in `/etc`. Do not commit it.

---

## Rules of engagement (for agents)

The owner has limited coding bandwidth. **Always**:

1. Work on a branch (`feat/…` or `chore/…`), never push to `main`.
2. Commit format: `<type>(<scope>): <imperative summary>`.
3. Open a PR via `gh pr create`. Wait for approval before merging.
4. Include a **rollback** command in the final reply
   (`git revert -m 1 <merge-sha>`).
5. **Do not** lower the default filter thresholds in `filters.js` to debug.
   Use `.env` overrides locally and revert before pushing.
6. **No spam.** Any change that could increase Telegram alert volume must
   explain the new dedupe / cooldown story in the PR description.

---

## Common pitfalls

- **rugscan-unreachable means no alert.** This is intentional. If you "fix"
  this by alerting anyway, you'll get rugged tokens in Telegram.
- **`.alerted-pairs.json` is the only persistence.** Deleting it (or losing
  the VM disk) re-floods Telegram on the next pass. Back it up if it matters.
- **Telegram legacy Markdown is unforgiving.** Always run new dynamic strings
  through `escapeMd()` in `telegram.js`. Symptom of breakage: silent failure
  + a Telegram API error in the logs.
- **DexScreener rate limits.** The default 60 s poll is conservative. Don't
  drop it below 30 s without proving you won't trip a 429.
- **digestRecorder is best-effort.** If you make it required, you couple
  solscanner's uptime to the digest service. Keep it optional.
- **Don't reuse the same Telegram chat for solscanner and the digest.** The
  digest has its own bot/chat env vars — see `scanners/digest/README.md`.

---

_Last updated: PR #5 (digestRecorder bridge) + PR #4 (24h volume + VA band emojis)._
