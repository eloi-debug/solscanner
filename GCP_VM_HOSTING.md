# GCP VM hosting — solscanner

This guide walks you through hosting **solscanner** (Solana token scanner +
Telegram alerter) on a Google Cloud Platform VM.

solscanner is designed to **share a VM** with the other Solana Trenches Stack
services. It depends on:

- **rugscan** (Python FastAPI risk service) — reachable at `RUGSCAN_URL`,
  default `http://127.0.0.1:8000`. solscanner skips alerts if rugscan is down.
- **scanner-digest** (the `scanners` monorepo) — solscanner writes each
  alert to the digest DB via `DIGEST_RECORDER_PATH`. Critical for the CEBER
  F2 risk modifier to build rugged-cohort history.

Shared bootstrap steps — creating the VM, firewall, SSH, OS-level setup,
sudoers — live in
[`scanners/GCP_VM_HOSTING.md`](https://github.com/eloi-debug/scanners/blob/main/GCP_VM_HOSTING.md).
**Read that first** for sections 1-7. This doc covers everything solscanner-specific.

---

## Table of contents

1. [What solscanner needs from the VM](#1-what-solscanner-needs-from-the-vm)
2. [Install Node.js](#2-install-nodejs)
3. [Clone + npm install](#3-clone--npm-install)
4. [Configure `.env`](#4-configure-env)
5. [Wire rugscan + digest cross-repo links](#5-wire-rugscan--digest-cross-repo-links)
6. [Install the systemd unit](#6-install-the-systemd-unit)
7. [Verify everything is running](#7-verify-everything-is-running)
8. [Day-2 operations](#8-day-2-operations)
9. [Backups](#9-backups)
10. [Migration: moving solscanner to a new VM](#10-migration-moving-solscanner-to-a-new-vm)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. What solscanner needs from the VM

| Resource           | Requirement                                                   |
| ------------------ | ------------------------------------------------------------- |
| OS                 | Debian 12 (or any modern Linux with systemd)                  |
| Node.js            | **20+** (uses `node --test`, top-level await, native `fetch`) |
| RAM                | ~80 MB RSS in steady state                                    |
| Disk               | < 100 MB (node_modules + alertHistory)                        |
| Open ports         | None — purely outbound                                        |
| Outbound network   | DexScreener, Helius, RugCheck, Telegram, rugscan (loopback)   |

### Cross-repo dependencies

| If you want…                                          | You must also run…     |
| ----------------------------------------------------- | ---------------------- |
| Any alerts at all (rugscan check is mandatory by default) | `rugscan` on the same VM at `127.0.0.1:8000` |
| CEBER (F2) to ever exit cold start                    | `scanners/digest` on the same VM, and `DIGEST_RECORDER_PATH` set in solscanner's `.env` |
| Daily Telegram digest of solscanner alerts            | `scanners/digest` on the same VM |

If you bring up solscanner without rugscan, every alert will be silently
suppressed (this is intentional — see `Common pitfalls` in the main README).

---

## 2. Install Node.js

Already covered in [scanners' guide section 7](https://github.com/eloi-debug/scanners/blob/main/GCP_VM_HOSTING.md#7-install-nodejs-python-build-tools).
If you skipped it:

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get -y install nodejs
node --version    # v20.x
```

---

## 3. Clone + npm install

```bash
cd ~
git clone https://github.com/eloi-debug/solscanner.git
cd ~/solscanner
npm install --omit=dev --no-fund --no-audit

# Sanity-check
npm test    # 42/42 should pass
```

---

## 4. Configure `.env`

```bash
cp .env.example .env    # if present — else create from the main README
$EDITOR .env
```

A known-good production config:

```bash
# Telegram (required)
TELEGRAM_BOT_TOKEN=<your_bot_token>
TELEGRAM_CHAT_ID=<your_chat_id>

# rugscan integration (required — alerts are suppressed otherwise)
RUGSCAN_URL=http://127.0.0.1:8000
RUGSCAN_TIMEOUT_MS=20000           # per-scan timeout; transient failures are
                                   # retried next tick, never blacklisted

# Helius (for CMSS and other deep enrichment)
HELIUS_API_KEY=<your_key>

# Scanning behavior
POLL_INTERVAL_SECONDS=60           # seconds — don't drop below 30s without
                                   # proving you won't trip a 429
MIN_LIQUIDITY_USD=10000
MIN_VOLUME_5M_USD=2000

# Filters (CMSS = Copycat Mint Sniper Score; F-spec F5)
CMSS_ENABLED=true

# Digest recorder — CRITICAL for CEBER cold-start exit.
# Point at the recorder module inside the scanners repo. The boot warning
# will tell you if you forget.
DIGEST_RECORDER_PATH=/home/agencyboldsights/scanners/digest/src/recorder

# Alert toggles
ALERTS_ENABLED=true
EXITS_ENABLED=false                # exits go through a separate bot — see
                                   # 'Common pitfalls' in README
```

Full env-var table lives in the main [`README.md`](./README.md).

---

## 5. Wire rugscan + digest cross-repo links

This is the part that bites everyone the first time. Make sure both
companion services are running before you `enable --now` solscanner.

### 5a. Confirm rugscan is reachable

```bash
curl -sS $RUGSCAN_URL/api/health
# {"status":"ok",...}
```

If this fails, fix rugscan first (see
[`rugscan/GCP_VM_HOSTING.md`](https://github.com/eloi-debug/rugscan/blob/main/GCP_VM_HOSTING.md)).

### 5b. Confirm the digest recorder path exists

```bash
ls -la $DIGEST_RECORDER_PATH.js
# -rw-r--r-- 1 agencyboldsights agencyboldsights ... recorder.js
```

If the file doesn't exist, the `scanners` repo isn't installed yet — set
that up first
([`scanners/GCP_VM_HOSTING.md`](https://github.com/eloi-debug/scanners/blob/main/GCP_VM_HOSTING.md)
sections 8-10).

### 5c. Smoke-test in foreground

```bash
cd ~/solscanner
node index.js
# Look for these two boot lines:
#   [Config] Digest recorder:  /home/agencyboldsights/scanners/digest/src/recorder
#   [BOOT] solscanner started
# Then Ctrl-C.
```

If `[Config] Digest recorder` is missing, your `.env` is wrong — go back
to section 4. If you instead see the warning:

```
[Config] ⚠️  DIGEST_RECORDER_PATH is not set — Solana alerts will NOT be recorded to the digest DB. CEBER (F2) will stay in cold start until this is wired.
```

…then the env var isn't being picked up. Confirm with
`grep DIGEST_RECORDER_PATH ~/solscanner/.env`.

---

## 6. Install the systemd unit

```bash
sudo tee /etc/systemd/system/solscanner.service > /dev/null <<'UNIT'
[Unit]
Description=solscanner — Solana token scanner + Telegram alerter
After=network-online.target rugscan.service
Wants=network-online.target

[Service]
Type=simple
User=agencyboldsights
WorkingDirectory=/home/agencyboldsights/solscanner
EnvironmentFile=/home/agencyboldsights/solscanner/.env
ExecStart=/usr/bin/node /home/agencyboldsights/solscanner/index.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now solscanner.service
sudo systemctl status solscanner.service --no-pager
```

The `After=rugscan.service` ensures rugscan boots first when the whole VM
restarts. solscanner does **not** retry within a tick — a rugscan call that
times out or is unreachable is treated as a *transient* failure: the token is
left un-blacklisted and re-scanned on the next poll tick (F4). Ordering the
units this way just avoids a flood of "rugscan unreachable" warnings during
the first few seconds of system boot.

---

## 7. Verify everything is running

```bash
# Service status
sudo systemctl status solscanner --no-pager

# Live tail
sudo journalctl -u solscanner -f

# Look for the boot banner showing both cross-repo wires:
#   [Config] Digest recorder:  /home/agencyboldsights/scanners/digest/src/recorder
#   [Config] rugscan URL:      http://127.0.0.1:8000
#   [BOOT] solscanner started

# Confirm alerts are landing in the digest DB
python3 -c "
import sqlite3
c = sqlite3.connect('/home/agencyboldsights/scanners/digest/data/digest.db')
print(c.execute('SELECT COUNT(*) FROM alerts WHERE chain=\"solana\"').fetchone())
"
```

After ~10 minutes you should see Solana alert counts climbing in the
digest DB, and Telegram alerts arriving (assuming any qualifying tokens
exist in the current market — quiet weekends do happen).

---

## 8. Day-2 operations

### Deploy a code update

```bash
cd ~/solscanner
git pull
npm install --omit=dev --no-fund --no-audit   # only when package.json changed
sudo systemctl restart solscanner
sudo journalctl -u solscanner -f --since '5 min ago'
```

### Inspect what's been alerted on

```bash
cat ~/solscanner/.alerted-pairs.json | jq 'length'        # count
cat ~/solscanner/.alerted-pairs.json | jq '. | to_entries | sort_by(.value.alertedAt) | reverse | .[0:5]'  # last 5
```

### Reset alert history (causes a re-flood next pass — be careful)

```bash
sudo systemctl stop solscanner
mv ~/solscanner/.alerted-pairs.json ~/solscanner/.alerted-pairs.json.bak
sudo systemctl start solscanner
```

### Test filter thresholds without touching production

```bash
# Run in foreground with overrides
cd ~/solscanner
MIN_LIQUIDITY_USD=1000 MIN_VOLUME_5M_USD=500 ALERTS_ENABLED=false node index.js
# Watch what would be alerted. Ctrl-C when satisfied. The running
# systemd unit is unaffected.
```

### Roll back

```bash
cd ~/solscanner
git log --oneline -5
git reset --hard <previous-sha>
sudo systemctl restart solscanner
```

---

## 9. Backups

solscanner has exactly one piece of state: `~/solscanner/.alerted-pairs.json`.
Lose it and the next pass will re-emit alerts for every currently-active
qualifying pair (Telegram flood for ~5 minutes, then deduped again).

If the flood is unacceptable, back this up daily:

```bash
crontab -e
# Add:
0 5 * * * cp /home/agencyboldsights/solscanner/.alerted-pairs.json /home/agencyboldsights/solscanner/.alerted-pairs.$(date +\%Y\%m\%d).json
```

Disk impact is trivial (~50 KB per snapshot). Prune old snapshots after
30 days.

---

## 10. Migration: moving solscanner to a new VM

```bash
# 1. On the OLD VM — capture state
sudo systemctl stop solscanner
cp ~/solscanner/.alerted-pairs.json ~/alerted-pairs-final.json
cp ~/solscanner/.env ~/solscanner-env-final
sudo systemctl start solscanner

# 2. Provision the new VM (scanners doc sections 1-7) and bring up rugscan
#    + scanners/digest there first (their respective GCP_VM_HOSTING.md migration
#    sections).

# 3. On the NEW VM — clone + npm install (sections 2-3 here)

# 4. Copy state from OLD -> NEW
gcloud compute scp agencyboldsights@solana-scanner:~/alerted-pairs-final.json \
                   agencyboldsights@solana-scanner-new:~/solscanner/.alerted-pairs.json
gcloud compute scp agencyboldsights@solana-scanner:~/solscanner-env-final \
                   agencyboldsights@solana-scanner-new:~/solscanner/.env

# 5. CRITICAL: update DIGEST_RECORDER_PATH in the copied .env if the path
#    on the new VM is different (e.g., different home directory). Default
#    is /home/<user>/scanners/digest/src/recorder.

# 6. Install systemd unit on NEW (section 6 here)

# 7. Stop on OLD, start on NEW
ssh agencyboldsights@solana-scanner       'sudo systemctl stop solscanner'
ssh agencyboldsights@solana-scanner-new   'sudo systemctl enable --now solscanner && sudo journalctl -u solscanner -n 50 --no-pager'

# 8. Watch for ~10 min. If alerts are landing and digest count is climbing,
#    decommission the old VM (after taking a boot disk snapshot — see
#    scanners doc section 16).
```

Since solscanner is purely outbound, there's no DNS to update. The
migration is dominated by getting rugscan + scanners up on the new VM
first.

---

## 11. Troubleshooting

### `[Config] ⚠️ DIGEST_RECORDER_PATH is not set`

The recorder bridge is missing. Add this line to `~/solscanner/.env`:

```
DIGEST_RECORDER_PATH=/home/agencyboldsights/scanners/digest/src/recorder
```

Then `sudo systemctl restart solscanner`. Without this, **Solana alerts
will never reach the digest DB and CEBER will be stuck in cold start
forever** — even after weeks of running.

### Boot says `rugscan unreachable, skipping check` for every pair

rugscan isn't running on this VM. Either:

- Start rugscan locally (see
  [`rugscan/GCP_VM_HOSTING.md`](https://github.com/eloi-debug/rugscan/blob/main/GCP_VM_HOSTING.md)), or
- Point `RUGSCAN_URL` at a remote rugscan instance.

Solscanner does **not** alert on pairs it couldn't rugscan-check — by design.

### Telegram alerts stopped arriving

```bash
# 1. Service alive?
sudo systemctl status solscanner --no-pager

# 2. Did it dispatch?
sudo journalctl -u solscanner --since "10 min ago" | grep -iE "dispatch|telegram|alert"

# 3. Bot token still valid?
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe"

# 4. Chat ID correct?
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getUpdates" | jq '.result[-1]'
```

### Service restart-loops with `MODULE_NOT_FOUND`

`npm install` skipped mid-way:

```bash
cd ~/solscanner
rm -rf node_modules package-lock.json
npm install --omit=dev
sudo systemctl restart solscanner
```

### DexScreener 429s in the logs

You polled too fast. Bump `POLL_INTERVAL_SECONDS` to `90` (90 s) and restart.
The default 60 s is already conservative; below 30 s is asking for trouble.

### Solana alert count in digest DB stays at 0

Even with `DIGEST_RECORDER_PATH` set, the recorder is best-effort and
will silently skip if it can't write. Confirm:

```bash
# Is the digest DB writeable by solscanner's user?
ls -la /home/agencyboldsights/scanners/digest/data/digest.db
# Should be owned by agencyboldsights:agencyboldsights, mode 644 or similar.

# Try a hand-written test
node -e "
const { recordAlert } = require('/home/agencyboldsights/scanners/digest/src/recorder');
recordAlert({
  chain: 'solana', token_address: 'TEST', symbol: 'TEST',
  detected_at: new Date().toISOString(), risk_score: 50
});
console.log('recorded');
"
sqlite3 /home/agencyboldsights/scanners/digest/data/digest.db \
  "SELECT * FROM alerts WHERE token_address='TEST'"
```

If that works but real alerts still don't land, check that `scanner.js`'s
call site is wrapping recordAlert (no try/catch swallowing errors silently
— it should be `await recordAlert(alert)` in the dispatch path).

### Service is consuming way more than 80 MB RSS

solscanner is a polling loop with minimal state — anything over 200 MB
sustained is a leak. Inspect:

```bash
ps aux --sort=-%mem | head -5
sudo systemctl status solscanner --no-pager | grep Memory
```

Most likely culprit: an unbounded Map in a custom filter. Restart as a
stopgap (`sudo systemctl restart solscanner`) and open an issue.

---

_Last updated for: solscanner (Node 20, depends on rugscan + scanners/digest),
Debian 12, GCP e2-small, as of May 2026._
