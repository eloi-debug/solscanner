# Solana Token Scanner

A Node.js MVP that polls DexScreener for newly listed Solana token pairs,
filters them by liquidity / volume / age, runs a RugCheck, and fires
formatted Telegram alerts — no duplicate alerts, no third-party API keys
required beyond Telegram.

---

## Project structure

```
solana-token-scanner/
├── index.js        ← Entry point — boots the polling loop
├── scanner.js      ← DexScreener fetch + scan orchestration + checkRug() placeholder
├── filters.js      ← All pair-level filter logic (age, liquidity, volume, txns)
├── telegram.js     ← Message builder + Telegram Bot API sender
├── storage.js      ← In-memory Set + JSON file persistence for alerted pairs
├── .env.example    ← Copy this to .env and fill in your values
└── package.json
```

---

## Quick start

### 1. Clone / copy the folder

```bash
cd solana-token-scanner
```

### 2. Install dependencies

```bash
npm install
```

### 3. Set up environment variables

```bash
cp .env.example .env
# Then edit .env with your values
```

| Variable               | Required | Default | Description                                      |
|------------------------|----------|---------|--------------------------------------------------|
| `TELEGRAM_BOT_TOKEN`   | ✅       | —       | From @BotFather on Telegram                      |
| `TELEGRAM_CHAT_ID`     | ✅       | —       | Your chat/channel ID (use @userinfobot to find)  |
| `POLL_INTERVAL_SECONDS`| No       | `60`    | How often to poll DexScreener                    |
| `MIN_LIQUIDITY_USD`    | No       | `5000`  | Minimum pool liquidity in USD                    |
| `MIN_VOLUME_5M`        | No       | `500`   | Minimum 5-minute volume in USD                   |
| `MIN_TX_COUNT_5M`      | No       | `10`    | Minimum combined buys+sells in last 5 min        |
| `MAX_PAIR_AGE_MINUTES` | No       | `30`    | Maximum pair age to consider "new"               |

### 4. Run

```bash
node index.js
# or with hot reload (Node 18+):
node --watch index.js
```

---

## Plugging in your RugCheck logic

Open **scanner.js** and replace the placeholder function:

```js
/**
 * @param {string} tokenAddress - Solana mint address
 * @returns {Promise<{ safe: boolean, score: number|null, flags: string[] }>}
 */
async function checkRug(tokenAddress) {
  // ← Your existing RugCheck logic here
  // Return { safe: true, score: 88, flags: [] }
  // or     { safe: false, score: 12, flags: ['mint authority enabled'] }
}
```

Pairs where `safe === false` are silently skipped and marked as seen so they
are not re-evaluated on the next cycle.

---

## Telegram message preview

```
🚀 New Solana Token Detected

🪙 PepeCoin (PEPE)
📊 Pair:   AbCd...XyZ
🔑 Token:  1234...5678

💧 Liquidity:         $12,500.00
📈 Market Cap / FDV:  $240,000.00
⚡ 5m Volume:         $3,400.00
🔁 Buys / Sells (5m): 42 / 18

🔗 View on DexScreener
```

---

## How it works

1. Every `POLL_INTERVAL_SECONDS` the scanner calls
   `GET https://api.dexscreener.com/token-profiles/latest/v1`
   which returns ~30 of the most recently listed token profiles.
2. Profiles are filtered to `chainId === 'solana'`.
3. For each Solana token, pair data is fetched from
   `GET https://api.dexscreener.com/latest/dex/tokens/{tokenAddress}`.
4. Each pair is checked against all five filters (chain, age, liquidity,
   volume, tx count). Failing pairs are skipped without being stored.
5. Passing pairs are run through `checkRug()`.
6. Safe pairs trigger a Telegram alert and are marked as alerted in both
   memory (fast lookup) and a local `.alerted-pairs.json` file (restart-safe).
7. A 350 ms delay between token requests and a 600 ms delay between Telegram
   sends keep the scanner well within rate limits.

---

## Notes

- The scanner does **not** require any DexScreener API key for the endpoints used.
- `.alerted-pairs.json` grows over time. You can safely delete it to reset the
  "seen" state — the scanner will then re-alert any pairs that still pass filters.
- For production, consider wrapping in `pm2` or a systemd service for auto-restart.
