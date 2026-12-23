# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Portfolio Tracker: a single-page React dashboard for tracking ETFs, stocks, startups, private equity, gold and cash, backed by a small Express API. UI copy, comments and docs are in **Italian** — keep new user-facing strings and comments in Italian to match.

## Commands

```bash
# Frontend dev (CRA, hot reload on :3000, proxies /api to :10000)
npm install && npm start

# Backend (separate deps in server/)
cd server && npm install && node server.js   # or npm run dev (nodemon)

# Tests (Jest via react-scripts, watch mode by default)
npm test
npm test -- --watchAll=false                 # single run (CI)
npm test -- -t "budget"                      # single test by name

# Server checks on the real server, no network (share link; ETF exposure)
npm run test:share
npm run test:exposure

# Production build + serve (server serves ../build if present)
npm run build && npm start                   # npm start = node server/server.js

# Docker (everything, :3000 → container :10000)
docker compose up --build --remove-orphans

# One-off migration of data/*.json into Supabase
MIGRATE_USER_ID=<uuid> node scripts/migrate.js
```

The pure, unit-tested core is six modules — [rebalance.js](src/rebalance.js), [transactions.js](src/transactions.js), [metrics.js](src/metrics.js), [tax.js](src/tax.js), [cashflow.js](src/cashflow.js), [exposure.js](src/exposure.js) — each with a sibling `*.test.js`. **Put new financial logic in one of them, never inside `App.js`**: `App.js` is untestable in practice, and a wrong number there looks exactly like a right one.

## Architecture

### Dual-mode backend (the central design constraint)

[server/server.js](server/server.js) runs in one of two modes, decided at boot by whether `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` are set:

- **Supabase mode** — multi-user. `requireAuth` ([server/auth.js](server/auth.js)) validates the Bearer JWT via `supabase.auth.getUser()` and sets `req.userId`; every query filters on it. The server client uses the **service-role key and bypasses RLS**, so the `req.userId` filter is the only tenant isolation on that path — never drop it. RLS policies in [supabase/schema.sql](supabase/schema.sql) protect the anon-key path as defence in depth.
- **Legacy mode** — single-user, no auth, JSON files in `data/` (`config.json`, `snapshots.json`) written with `writeJsonAtomic`.

The same fallback exists on the frontend: [src/supabaseClient.js](src/supabaseClient.js) exports `null` when the `REACT_APP_SUPABASE_*` env vars are missing, and [src/AuthGate.jsx](src/AuthGate.jsx) then mounts `App` directly with no login. **Any new endpoint or data path must work in both modes** — that invariant is what keeps the migration incrementally shippable (see [MIGRATION_SAAS.md](MIGRATION_SAAS.md)).

`App` is keyed by `session.user.id` in `AuthGate` so switching users forces a remount and clears localStorage-cached state.

### Data flow

Server is the source of truth; localStorage is a fallback cache only (`useLS` namespaces keys per user id).

- On mount `App` GETs `/api/config` and `/api/snapshots`. If config is absent it **resets local state to defaults** rather than keeping the cached previous user's data.
- All writes go through a **1.5s debounced auto-save** effect to `POST /api/config` (see around [App.js:1233](src/App.js#L1233)); there is no manual save button. `configLoaded` gates it so the initial load doesn't immediately echo back.
- All client→server calls go through `apiFetch` ([src/api.js](src/api.js)), which prefixes `REACT_APP_API_URL` and attaches the Supabase access token.

Config is stored as **one JSONB blob per user** (`portfolios.data`: `{ version, totalCash, assets[], startups[], assetClasses[], goldEtf, physGold, settings, transactions[], cashflow[] }`, `version: 5`), snapshots as one row per month with `unique (user_id, year, month)` driving the upsert. `toClientSnap` maps snake_case rows back to the client's camelCase shape — the wire contract has been kept identical to the pre-Supabase file format.

### Read-only sharing

`portfolios.share_token` (random 24-byte base64url) + `share_enabled` back a public link at `/p/<token>`. `GET /api/public/:token` is the **only** unauthenticated data route: it validates the token against `TOKEN_RE` *before* querying (an empty/malformed token must never match rows whose `share_token` is null), requires `share_enabled`, and returns `{ config, snapshots }` with `user_id` never leaving the server and **`transactions` and `cashflow` stripped by `publicConfig`** (the movement log says when and at what price you bought, the monthly budget says what you earn — far more than sharing a portfolio implies; strip them server-side, never only in the UI). Owner-side `GET/POST/DELETE /api/share` stay behind `requireAuth`; `DELETE` flips `share_enabled` without dropping the token, so revoke/re-enable reuses the same link.

On the client, `AuthGate` matches the `/p/<token>` pathname *before* the session logic and mounts `App` with `shareToken`, which sets `readOnly`: config+snapshots come from the public endpoint, the debounced auto-save and the price-refresh interval bail out, the Impostazioni tab is filtered out and every mutating control is hidden. Frontend gating is cosmetic — the API is the actual boundary. Run both checks with `npm run test:share` (real server, both modes) and `npm test` (`src/App.share.test.js` covers the DOM).

### Financial logic

#### [src/rebalance.js](src/rebalance.js)

- `snapKey(asset)` — identity of an asset **across snapshots**, derived from the slugified name, deliberately *not* `id` (ids are random and regenerate on delete/re-add, which would split the history and count a repurchase as a contribution). Use it for any cross-snapshot lookup and as Recharts `dataKey`.
- `isTotalTargetAsset` — assets whose target % is measured against the **whole net worth** (gold, crypto) rather than the ETF sub-portfolio.
- `calcRebalancingTwoLevel` — level 1 funds the total-target items, level 2 sends the leftover budget to `calcRebalancing`, which distributes proportionally to normalized targets, **buy-only, never sells**, with a rounding-remainder fixup so the buys sum exactly to the budget.
- `calcRebalancing(assets, totalVal, budget, band)` — `band` is the tolerance in percentage points below target under which an asset is left alone. With `band > 0` the leftover budget goes only to out-of-band assets; with `band = 0` (default) behaviour is unchanged. Deltas are measured against the *current* total, not total+budget — see the `ponytail:` note there before changing it.
- Startups have a lifecycle (`active` / `exit` / `failed`); configs written before the field existed count as active.
- `portfolioBreakdown` feeds the Excel export (topbar → "Esporta Excel"): macro-categories in Overview order, each position with % of its category, % of net worth, and weight vs target on the target's own base. It **replicates** App.js's bases (`grandTotal`, `etfSubTotal`, `goldPct`) — change them in both places; `src/App.export.test.js` compares the file against the on-screen allocation. [src/xlsx.js](src/xlsx.js) is a dependency-free .xlsx writer (stored zip + SpreadsheetML) plus the sheet layout, no financial logic.

#### [src/transactions.js](src/transactions.js) — the movement register

Optional and per-asset: `holdingFor(asset, txs)` returns the position derived from the movements when the asset has any, otherwise the hand-entered `quantity`/`costBasis`. `App.js` projects that onto the asset objects in **one** memo, so every downstream calculation keeps reading the same fields and knows nothing about the register. Consequences: `assets`/`goldEtf` in `App.js` are *derived*; the state setters and everything persisted use `storedAssets`/`storedGoldEtf`. Never save a derived position back to the config.

`costBasis` is deliberately **not** rounded: with fractional share counts a 2-decimal average price stops reconstructing the cost (~1 € on 30 k) and the displayed performance drifts. Rounding is the UI's job.

#### [src/metrics.js](src/metrics.js) — return and risk

Volatility, Sharpe and Sortino return `null` below 12 monthly observations and are flagged as indicative below 24 (`riskQuality`): a ratio built on five months describes which months landed in the sample, not the portfolio. `buildHistory` keys positions on `snapKey`, so deleting and re-adding an asset does not read as an external cash flow. `benchmarkSeries` compares the portfolio's return index against an asset already tracked in the snapshots — there is no historical price feed, and an asset held at quantity 0 works as a pure price tracker.

#### [src/cashflow.js](src/cashflow.js) — the monthly budget

Income and expenses are hand-entered, one record per `(year, month)` in `config.cashflow`. **What was invested is never entered**: `investedByMonth` derives it from the transaction register (buys gross+fee, minus sell proceeds, dividends excluded — they are produced by the portfolio, not paid into it). A second field would be a second source of truth for the same number, and the two would diverge on the first distracted month.

Rates are measured on *total* income (salary + extra), and aggregate rates are recomputed from the totals, never averaged from the monthly percentages — otherwise the 13th-salary month weighs the same as an ordinary one. Income of zero yields `null`, not `0`: a rate on a zero denominator is missing data, and showing 0% asserts something false.

`emergencyFund` sizes the reserve on the mean expense of the last `EF_WINDOW` months *that have expenses recorded* (a blank month is not a cheap month), and `investableThisMonth` subtracts the shortfall **before** anything is invested — liquidating the reserve during an emergency means selling at the worst possible moment. The result feeds the rebalancing budget (Bilancio tab → "Usa come budget", or the button next to the budget field in Ribilanciamento), which is the bridge between the salary and the portfolio.

#### [src/tax.js](src/tax.js) — Italian tax

Uses **LIFO** lots (the regime amministrato criterion), deliberately different from the average cost used elsewhere to display performance. The rule that makes the module necessary: ETF gains are *redditi di capitale* and ETF losses are *redditi diversi*, so **they do not offset each other** — a year can close with +1000 and −1000 and still owe 260 €. Losses enter a four-year carry-forward pool, oldest spent first.

#### [src/exposure.js](src/exposure.js) — look-through exposure

Combines the composition of every ETF into one: companies, sectors, countries. Weights are **market value** (`lastPrice × quantity`) over the value of the ETFs that have data, never share counts; `scale` converts to net worth (`null` on a zero denominator). An ETF without data leaves the denominator and is declared in `coverage`, never silently counted as zero.

- **Company identity** (`assignKeys`): alias table (Alphabet A/C, Samsung ordinary/preferred, TSMC share/ADR…) → first 8 ISIN characters for US/CA → same ISIN or same normalized name for the rest. A US and a foreign security sharing a name are *not* merged unless they are in the alias table: two rows for one company beat one row for two.
- **Certainty**: JustETF publishes only each fund's top 10, so a company missing from a list may weigh up to that fund's tenth holding (0 when the fund holds no more than what is listed). `certain` is true only if the company would stay in the top 10 in the worst case, including companies never seen anywhere. Company weights are therefore lower bounds — keep the ≈ marker and its explanation.
- **Taxonomy**: JustETF's English names (the FactSet sectors, plus GICS variants) map to Italian labels, and the label is the merge key; unknown names pass through unchanged. "Other" is never redistributed, always last, and absorbs whatever is missing to 100.
- **What is queried** (`exposureAssets`): assets with a value and a valid ISIN (check digit included), except the Crypto, Oro, Commodity and Azione classes; `goldEtf` is not in `assets`. Single stocks are not supported yet and are declared as excluded. **Bond** ETFs count for countries and sectors; their issuers are not companies and stay out of the ranking, but the fund stays in the denominator.

[src/Exposure.jsx](src/Exposure.jsx) is the first card of the Analisi tab (import it with its extension: on case-insensitive disks `./Exposure` resolves to `exposure.js`). `useExposure` lives in `App` so data survives tab switches; it fetches only while the tab is open, one request per ISIN, keyed on the ISIN set — price refreshes only recompute. Exposure data never enters the config or the auto-save.

### ETF composition source

`GET /api/exposure?isin=[&refresh=1]` ([server/exposure.js](server/exposure.js)) is public like `/api/quote`: no user data, and the shared view needs it. It scrapes the English JustETF profile page (`data-testid` attributes) and, when the page offers "Show more", two Wicket calls that need the page's session cookies — node-fetch v2 does not keep them, so they are carried by hand. If expansion fails the visible rows are used and the record is `partial`.

- **Doubtful data is a failed read, never stored.** `status: "none"` (gold ETCs, Bitcoin ETPs) requires positive proof that the page is that ISIN's profile; a block page, a redirect or a changed structure must throw. Percentages, the declared top-10 total and the ~100% sums are validated first.
- Archive: table `etf_exposure` (Supabase, RLS on with no policies, service role only) or `data/exposure.json` (legacy), behind an in-memory cache. **The archive is optional**: with the table missing the server warns once, runs from memory, and starts saving by itself once the table exists.
- TTL 7 days (1 day if `partial`); `refresh=1` re-reads only data older than 24 h; upstream failure → last good record with `stale: true`, or 502 if there is none; failures are cached for 2 minutes. At most 2 ETFs are read at once, 25 s each, so six ETFs on a cold start answer within 75 s even in the worst case, under the usual 100 s hosting-proxy limit: re-check that sum before raising a timeout.
- The file must stay directly in `server/` — the Dockerfile copies only `server/*.js`. Fixtures live in `scripts/fixtures/` and are test-only.

### Price sources

`/api/quote?isin=` proxies JustETF (European ETFs, 12-char ISIN). `/api/gold-price` proxies gold-api.com XAU/EUR and derives €/g and 18kt (÷31.1035 × 0.75). Both responses go through `cachedPrice` (in-memory Map, 5-minute TTL): the proxies are public and every client refresh would otherwise be an upstream call. `GET /health` is public and is what the Docker healthcheck probes — `/api/snapshots` answers 401 in Supabase mode. That endpoint uses a custom `https.Agent` pinned to 1.1.1.1/8.8.8.8 because Railway's musl resolver intermittently throws ENOTFOUND for that host — don't remove it. Both endpoints are public (no `requireAuth`) since they carry no user data.

## Frontend design system

- [src/styles.css](src/styles.css) is the one stylesheet. Tokens live on `:root` (dark, the default theme) and `[data-theme="light"]`; the legacy names (`--text-muted`, `--bg-card`, `--green`, …) are aliases of the new tokens because many inline styles in `App.js` still read them. Parameters were dealt with the taste skill, not picked: palette cool-grey-cobalt, Geist + Geist Mono (self-hosted in `src/fonts`, OFL), radius `sharp`, `solid` buttons, `initial` mark.
- [src/ui.js](src/ui.js) holds presentation-only helpers (`Money`, `SegmentedBar`, the sliding tab indicator, the Recharts chrome constants). No financial logic there either.
- Rules: one filled `.btn-primary` per view; colour stays 90–95% neutral (the accent is for the primary action, focus and the active state); never violet (OKLCH hue 270–330); the chart palette in `App.js` was validated with the dataviz `validate_palette.js` against `#ffffff` and `#141518`, re-run it if a slot changes; grids are solid hairlines and bars stay ≤ 24px; motion is transform/opacity only, nothing animates on scroll, `prefers-reduced-motion` is honoured.
- The DOM tests rely on exactly two nav buttons per tab (sidebar + bottom nav), the tab order, the table column order and a single `role="status"` element (the toast): keep them when touching the shell.

## Env

`REACT_APP_*` vars are baked into the CRA bundle at build time (hence the `ARG`/`ENV` pairs in the [Dockerfile](Dockerfile)) — public keys only. Server secrets (`SUPABASE_SERVICE_ROLE_KEY`) live in `server/.env` and must never reach the browser.
