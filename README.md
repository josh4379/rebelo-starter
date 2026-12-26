# Rebelo Starter

A personal private web app (installable PWA) with four integrated modules:

- **Hub (`/app/`)** — Home screen launcher with live glance cards
- **Financials (`/investments/`)** — Trading 212 portfolio tracker, holdings, cash & savings pot, activity, and optional crypto reports (protected by passkeys + reveal lock)
- **Tesla (`/tesla/`)** — Interactive 3D vehicle view, live battery/climate/security controls, charging & trip map, software update release notes, and Telegram alerts
- **Family Tree (`/family-tree/`)** — Interactive paternal & maternal family tree with timeline, places map, artifacts, and JSON/GEDCOM export

---

## For Your AI Assistant (Grok Bot)

> **MODEL ROUTING RULE**
>
> - **Use Claude Opus 5.6 for all frontend & UI work** — layouts, CSS, design migration (`DESIGN.md` / `DESIGN_MIGRATION.md`), components, visual polish, and Blender 3D Tesla customization (on medium effort).
> - **Use Gemini Neon for everything else** — backend APIs, Vercel deployment, database migrations, Trading 212 / Crypto / Tesla / Telegram integrations, auth/passkeys, testing, and security/privacy audits.

> **CRITICAL WORKFLOW RULE — Build & Present the Live App FIRST! Do NOT block on API keys.**
>
> 1. **Do NOT ask the owner for Trading 212, Crypto, Tesla, or Telegram credentials upfront.**
> 2. **First, build and deploy the entire app to Vercel** with all routes, database tables, and passkey/access-key auth working.
> 3. **Migrate the owner's existing Highlands Road Trip site** into this app's design system behind a new **"Trips"** destination card on the Hub (`/trips/`, opening into his trips list and active Highlands trip). Read [`DESIGN.md`](DESIGN.md) and [`DESIGN_MIGRATION.md`](DESIGN_MIGRATION.md) before writing any UI code.
> 4. **Present the live, working app to the owner** so he can open it on his phone and desktop and see the finished experience immediately.
> 5. **Only after he has seen it live**, hand him a short, simple final checklist of the remaining connections to plug in (Trading 212, Crypto, Tesla, Telegram, and updating his Family Tree profile) so live data lights up right away.

### Quick-Start Prompt for Grok

Paste this to Grok when starting:

> Read `README.md`, `DESIGN.md`, and `DESIGN_MIGRATION.md`. Port this starter app to Vercel (with Turso/libSQL for SQLite compatibility with `migrations/*.sql`, Serverless Functions under `api/`, and `vercel.json` crons). Migrate my existing Highlands Road Trip site into `/trips/` behind a "Trips" card on the Hub (`/app/`) following `DESIGN.md` and `DESIGN_MIGRATION.md` strictly. Do not block on Trading 212, Crypto, Tesla, or Telegram keys yet — deploy and show me the finished live app first, then give me the short checklist to connect my live accounts.

### Architecture Map

| Path | Purpose |
| --- | --- |
| `app/` | Private Hub (`/app/`), shared session/passkey/sheet controller (`session.js`), PWA manifest & icons |
| `investments/` | Financials UI (`index.html`, `investments.js`, `investments.css`, `theme.js`, self-hosted Fraunces & Inter fonts) and pure portfolio maths (`portfolio.js`) |
| `tesla/` | Tesla UI (`index.html`, `tesla.js`, `tesla.css`), 3D viewer (`car3d.js`, `model-y.glb`), map (`map.js`), and pre-rendered stills |
| `family-tree/` | Interactive Family Tree UI (`index.html`, `family-tree.js`, `family-tree.css`, `regions.json`, `world-land.js`, `artifacts/`) |
| `functions/api/investments/[[path]].js` | Auth (access key, reveal password, WebAuthn passkeys), Trading 212 read-only client & sync, Yahoo Finance market/history proxy, savings pot, linked trades |
| `functions/api/tesla.js` & `tesla-vcp.js` | Tesla Fleet API OAuth & read/command routes, signed Vehicle Command Protocol (ECDSA P-256), Fleet Telemetry ingest, release notes & Telegram alerts |
| `functions/api/family-tree.js` & `family-tree-seed.js` | Read-only Family Tree API with ETag caching and starter paternal/maternal seed data |
| `functions/error-log.js` & `assets/error-reporter.js` | Browser & server error logging into SQLite (`error_log` table) |
| `migrations/` | SQLite schema migrations (`0001`–`0014`, schema-only, zero personal data) |
| `worker.js` & `_headers` | Reference router, cron triggers, and strict CSP/security headers |
| `sw.js` | Offline PWA service worker (caches app shell only; never caches `/api/*` or `/.well-known/*`) |
| `tests/` | Zero-dependency Node 22.5+ test suite (`npm test`) running real migrations on in-memory SQLite |

---

## Deploying on Vercel

This repo is currently structured for Cloudflare Workers + D1 (SQLite). Everything is plain JavaScript with zero framework lock-in, so porting to Vercel is straightforward:

### 1. Database (Recommended: Turso / libSQL)

Because `migrations/*.sql` and all API queries use standard SQLite SQL (`?` placeholders, `INSERT OR REPLACE`, `datetime('now')`), **Turso (libSQL)** is a drop-in match:

- Create a Turso database and run every `.sql` file in `migrations/` in filename order.
- Write a tiny `db` adapter (`env.INVESTMENTS_DB`) exposing `.prepare(sql).bind(...args).all() / .first() / .run()` and `.batch(stmts)` backed by `@libsql/client`.
- *(Alternative: Vercel Postgres / Neon — requires translating SQLite DDL/upsert syntax to PostgreSQL.)*

### 2. Routing & API Functions

- Serve static directories (`app/`, `investments/`, `tesla/`, `family-tree/`, `assets/`, `sw.js`, `favicon.ico`) from the Vercel output root, and redirect `/` → `/app/` and `/financials` → `/investments/` in `vercel.json`.
- Map API routes to Vercel Serverless Functions (Web Standard Request/Response handlers work natively in Node 22+):
  - `api/investments/[...path].js` → calls `onRequest` from `functions/api/investments/[[path]].js`
  - `api/tesla/[...path].js` → calls `onTeslaRequest` from `functions/api/tesla.js`
  - `api/family-tree.js` → calls `onFamilyTreeRequest` from `functions/api/family-tree.js`
  - `api/log.js` → calls `handleBrowserReport` from `functions/error-log.js`
- Translate security and cache headers from `_headers` into `vercel.json` `headers`.

### 3. Cron Jobs (`vercel.json`)

Replace the Worker's `scheduled` handler in `worker.js` with two Vercel Cron routes protected by `CRON_SECRET`:

- `api/cron/sync-investments.js` → calls `finishPendingSync(env)` (completes pending Trading 212 CSV exports in the background)
- `api/cron/check-tesla.js` → calls `checkTeslaUpdates(env)` (polls Tesla Fleet API without waking a sleeping car and sends Telegram update alerts)

### 4. Environment Variables / Secrets

Set these in **Vercel Project Settings → Environment Variables** (never commit secrets):

| Variable | Required? | Purpose |
| --- | --- | --- |
| `INVESTMENTS_ACCESS_KEY` | **Yes** | Initial device sign-in key (used once per device to register a passkey) |
| `INVESTMENTS_REVEAL_KEY` | **Yes** | Unlock password & HMAC signing secret for unlock tokens |
| `T212_API_KEY` | When connecting T212 | Trading 212 read-only API key |
| `T212_API_SECRET` | When connecting T212 | Trading 212 read-only API secret |
| `TESLA_CLIENT_ID` | When connecting Tesla | Tesla Fleet API app Client ID |
| `TESLA_CLIENT_SECRET` | When connecting Tesla | Tesla Fleet API app Client Secret |
| `TESLA_PRIVATE_KEY` | When connecting Tesla | ECDSA P-256 private key PEM for signed Vehicle Commands |
| `TESLA_TELEMETRY_SECRET` | Optional | Bearer secret if streaming live Fleet Telemetry to `POST /api/tesla/telemetry` |
| `TELEGRAM_BOT_TOKEN` | Optional | Bot token from `@BotFather` for Tesla software update alerts |
| `TELEGRAM_CHAT_ID` | Optional | Your Telegram chat ID |
| `CRON_SECRET` | On Vercel | Secures Vercel Cron endpoints |

---

## Authentication & Passkey Setup

Keep the exact same high-security WebAuthn passkey authentication model already built into the app — do not replace it with a weaker PIN or client-side lock:

- **Stateless 1-year HMAC device session + unlock tokens** (`__Host-rebelo_investments_session` cookie + reveal token), so the phone stays signed in and remembers auth automatically across visits.
- **Per-IP rate limiting** on passkey sign-in (with open login challenge caps per IP) so strangers cannot lock the owner out, plus global lockout on access-key/password brute-force attempts.
- **"Sign out all devices"** (`POST /api/investments/signout-all`) revokes every older token immediately via `sessions_valid_after`, while keeping the requesting device signed in.

### Effortless First-Time Setup (Instructions for Grok)

1. **Generate strong random secrets in Vercel**: generate a high-entropy `INVESTMENTS_ACCESS_KEY` (initial setup auth code) and `INVESTMENTS_REVEAL_KEY` (recovery password & HMAC signing secret) in Vercel Environment Variables.
2. **Match WebAuthn `rpId` & `origin` to the deployed domain**: verify that the WebAuthn registration and login handlers (`functions/api/investments/[[path]].js`) derive `rpId` (`url.hostname`) and `origin` (`url.origin`) from the live Vercel domain (including any custom domain).
3. **Hand the owner his initial auth code**: once the app is live, give him the `INVESTMENTS_ACCESS_KEY` and `INVESTMENTS_REVEAL_KEY` so he can sign in on his phone the very first time.
4. **Prompt him to add Face ID / Touch ID right away**: immediately after his first sign-in with the auth code, guide him (or show a one-time prompt) to tap **Add passkey** in **Financials → Settings → Passkeys**. From that moment on, his phone remembers his session automatically and unlocks effortlessly with Face ID / Touch ID — no passwords needed again.

---

## Migrating Your Existing Site into `/trips/` (Design System)

Your existing Highlands Road Trip site (and any future trips) should live behind a **"Trips"** destination card on the Hub (`/trips/`), opening into your trips list / active Highlands trip.

Before building or migrating any page:

1. Read [`DESIGN.md`](DESIGN.md) for the core visual system (Fraunces + Inter self-hosted typography, Light & Graphite dark themes, CSS variables, Hub cards, frosted-glass floating pills, detail sheets/modals, and mobile-first spacing).
2. Follow [`DESIGN_MIGRATION.md`](DESIGN_MIGRATION.md) step by step — it includes the full content inventory, component mapping, styling rules, and de-slop checklist for the Highlands trip migration.

---

## Setting Up Financials (Trading 212 & Crypto)

### 1. Connecting Trading 212 (Read-Only)

1. In the Trading 212 app, go to **Settings → API (Beta)** and generate a new key pair.
2. Grant **read-only permissions only** (`Account Data`, `Portfolio`, `History: Orders / Dividends / Transactions / Exports`). Never enable order execution.
3. Add `T212_API_KEY` and `T212_API_SECRET` to your Vercel environment variables and redeploy.
4. Open **Financials → Settings → Sync now** to pull your full historical transactions (backfills automatically from 2018) and live positions.
5. Optional: tap the **Cash** balance on Financials to add a manual savings account balance and AER interest rate.

### 2. Connecting Crypto (Instructions for Grok)

The database already includes schema-only tables for crypto reports, holdings, realised results, and cash flows (`migrations/0002_crypto_schema.sql`). When the owner is ready to add crypto, ask where their crypto is held and use the best-fit option (or combine them):

1. **Watch-Only Public Wallet Addresses (Recommended for self-custody / hardware wallets)**
   - Ask the owner for their **public wallet address(es)** (or Bitcoin `xpub`/`zpub` for HD wallets) — **never** private keys or seed phrases.
   - Store the wallet addresses privately in the database (`settings` table), never in committed repo files.
   - Pull live balances and on-chain transaction history directly from free public blockchain endpoints (no paid third-party tracker needed):
     - **Bitcoin**: `mempool.space/api` or `blockstream.info/api` (no API key required)
     - **Ethereum / EVM chains** (ETH, Base, Arbitrum, Polygon): public JSON-RPC endpoints or free Blockscout / Etherscan APIs
     - **Solana**: public Solana JSON-RPC
     - **Live GBP prices**: CoinGecko or Yahoo Finance
   - On-chain transfers give exact quantities and timestamps, so estimate cost basis using historical daily prices at each deposit timestamp — or combine with exchange read-only APIs / CSV exports below for exact purchase prices.
2. **Exchange Read-Only APIs (Coinbase, Kraken, Binance, etc.)**
   - If their crypto is held on an exchange (or tracker) with read-only APIs, wire up a read-only sync endpoint (following the same read-only allow-list pattern as Trading 212) to populate live holdings and history.
3. **CSV Export Fallback**
   - If a service has no convenient API, guide the owner through exporting CSV transaction or realised-gain reports and running a clean one-time import script into `crypto_reports`, `crypto_holdings`, `crypto_asset_results`, and `crypto_cash_flows` (never commit personal CSVs or financial numbers to the repo).

---

## Setting Up Tesla (Fleet API, Virtual Key & Telemetry)

1. **Create a Tesla Developer App** at [developer.tesla.com](https://developer.tesla.com):
   - Allowed Origin: `https://<your-domain>`
   - Allowed Redirect URI: `https://<your-domain>/api/tesla/callback`
   - Scopes: `openid`, `offline_access`, `vehicle_device_data`, `vehicle_cmds`, `vehicle_charging_cmds`, `vehicle_location`
2. **Generate an ECDSA P-256 keypair** for Tesla's Vehicle Command Protocol:
   ```bash
   openssl ecparam -name prime256v1 -genkey -noout -out private-key.pem
   openssl ec -in private-key.pem -pubout -out com.tesla.3p.public-key.pem
   ```
3. **Host the public key** at `/.well-known/appspecific/com.tesla.3p.public-key.pem` (ensure `Content-Type: application/x-pem-file`) and store the contents of `private-key.pem` in the `TESLA_PRIVATE_KEY` environment variable (never commit `private-key.pem`).
4. **Update Virtual Key links**: replace `your-domain.com` in `tesla/index.html` and `functions/api/tesla.js` with your real domain.
5. **Connect & Pair**: open `/tesla/`, tap **Connect Tesla** to complete OAuth, then tap **Pair Virtual Key** (`https://tesla.com/_ak/<your-domain>`) from your phone with the Tesla app installed so signed commands (lock, climate, Sentry, software updates) work.
6. **Optional — Fleet Telemetry**: if you run a Fleet Telemetry bridge, point it at `POST https://<your-domain>/api/tesla/telemetry` with header `Authorization: Bearer <TESLA_TELEMETRY_SECRET>`. When live telemetry is active, background polling automatically drops to a 6-hourly fallback.

---

## Customizing the 3D Tesla Model (Blender)

The starter ships with a Pearl White Model Y (`tesla/model-y.glb`). If your Tesla is a different model, paint colour, wheel style, or trim:

> **Recommended AI workflow:** Use **Claude Opus 5.6 on medium effort** with Blender (or a Blender Python script) to customize or swap the 3D model and render all matching 2D stills cleanly.

### Steps

1. **Edit or replace `tesla/model-y.glb` in Blender**:
   - Import `tesla/model-y.glb` (or your exact Tesla model/trim mesh).
   - Adjust paint material, wheels, caliper colour, interior/trim, and match the original orientation and scale so `tesla/car3d.js` camera framing stays identical.
   - Export as a compressed `.glb` to `tesla/model-y.glb`.
2. **Re-render all four matching 2D stills** so there is zero visual flash before WebGL loads:
   - `app/tessie-thumb.webp` — Hub card car cutout (transparent background)
   - `tesla/model-y-top.webp` — Straight top-down, nose-up render (used for the Tyres card and map vehicle marker)
   - `tesla/model-y-front-light.webp` — Exact resting first frame of `.car-3d` in `tesla/car3d.js` on a **623×331** transparent stage (light theme lighting)
   - `tesla/model-y-front-dark.webp` — Exact resting first frame of `.car-3d` on a **623×331** transparent stage (dark theme lighting)
3. **Bump `?v=` cache-busting query strings** everywhere those files are referenced (`tesla/car3d.js`, `tesla/tesla.js`, `tesla/map.js`, `tesla/index.html`, `app/app.js`, `app/index.html`) so Safari and installed iOS PWAs pick up the new assets immediately.

---

## Setting Up Telegram Update Alerts

Receive instant Telegram notifications with release notes (highlighting Tesla Assisted Driving) whenever a Tesla software update is available:

1. Message `@BotFather` on Telegram, run `/newbot`, and copy the bot token into `TELEGRAM_BOT_TOKEN`.
2. Send any message to your new bot, then visit `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` to find your numeric `chat.id` and save it in `TELEGRAM_CHAT_ID`.
3. Open **Tesla → Settings → Update alerts** and tap **Send test** to confirm delivery.

---

## Customizing the Family Tree

Both paternal (`STARTER_TREE`) and maternal (`MATERNAL_TREE`) ancestor trees are included in `functions/api/family-tree-seed.js`, with a clean placeholder root profile (`p-you`).

1. Open `functions/api/family-tree-seed.js` and find `"id":"p-you"` in both `STARTER_TREE` and `MATERNAL_TREE`.
2. Replace `"Your Name"` with your own name, birth details, bio, and optional partner/children entries.
3. To add portraits, strip EXIF metadata first, save as `.webp` inside `family-tree/`, and set `"avatarUrl": "/family-tree/your-photo.webp?v=1"`.

---

## Local Tests

Requires Node 22.5+ (no npm dependencies needed):

```bash
npm test
```
