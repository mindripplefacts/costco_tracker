# Gate 1 — Independent Full-Structure Architect Review

- **Date:** 2026-12-29
- **Commit Reviewed:** `58f5aea`
- **Structural Grade:** **`C+`**
- **Verdict:** Security posture, privacy boundaries, and core eligibility/PII domain logic are unusually strong for Step 1, and the repo is compact enough to refactor cleanly. However, concrete concurrency/data-integrity bugs, doc-vs-code drift (Next.js vs. Vite/Express), missing CORS/routing/adapter seams, and unfixed `.limit()` query ordering should be resolved **before** bolting Step 2 automation onto `server.js` and `src/App.tsx`.

## What's Working Well
- **Server-authoritative Firestore rules** (`firestore.rules`): all client writes denied; `priceCache` fully private; default-deny catch-all.
- **Clean domain core** (`packages/core/src/*`): depends only on `zod`, zero DOM/Node deps, reusable across Web, backend, Capacitor, and Tauri.
- **Privacy-by-design receipt intake**: in-memory image processing, post-auth `6mb` parser, outward-rounded opaque blackout masks, EXIF strip, linear-time PII scrubbing, zero raw upstream error leaks.
- **Security & CI baseline**: CSP/HSTS/COOP/`no-store`, `email_verified` + `checkRevoked`, SHA-pinned Actions with `env:`-passed inputs.
- **Honest gate tracking**: Gate 5 correctly blocks public Reddit launch on free-tier Gemini training and Apify `gdx-api` ToS risk.

## Structural Risks & Drift

### High
1. **Cross-user overwrite & duplicate-item race in `POST /api/v1/receipts`** (`server.js:362-396`) — `receiptId` truncates `uid` to 12 chars (`rcpt_${uid.slice(0,12)}_${key}`), and if `ownerId !== req.user.uid`, execution falls through to `batch.set()` and overwrites another user's receipt. Concurrent duplicate calls also race outside a transaction.
2. **Non-transactional lost-update & orphan-alert bugs** (`server.js:272-295, 480-483, 517-580, 587-615`) — `PATCH /tracked-items/:id` and `DELETE /tracked-items/:id` do `get()` → mutate outside transactions; deleting receipts/items leaves orphan `alerts`; `DELETE /me` queries without `.limit(400)` loop and doesn't handle `auth/user-not-found`.
3. **Unfixed `.limit()` before JS sort & silent export truncation** (`server.js:254-256, 455-462, 493-500`) — `receipts` (200) and `trackedItems` (500) lack Firestore `.orderBy()`; `/me/export` truncates silently without pagination or a `truncated` flag.
4. **No CORS middleware for Capacitor/Tauri** (`server.js:39-65` vs `src/lib/api.ts:11`) — native WebView origins (`capacitor://localhost`, `tauri://localhost`, `https://localhost`) will fail API calls despite `VITE_API_BASE_URL`.
5. **No real routing (`/privacy`, `/terms`, `/unsubscribe`) or `AuthAdapter`** (`src/App.tsx:43-45, 812-847`, `src/lib/firebase.ts:10, 31-39`) — legal docs are modal-only (OAuth verification needs crawlable URLs); `signInWithPopup` + static `firebase-applet-config.json` blocks Capacitor/Tauri and multi-env configs.
6. **Severe Docs vs. Reality drift** — `docs/architecture.md` still describes Next.js App Router, `pre-spike`, `uid`/`itemTrackId`, client writes; `firebase-blueprint.json` lacks nullability/enums/`priceHistory`/`productUrlId`; `itemNumber` is 4–10 digits in code vs 4–12 in blueprint/rules comment; `package.json` (`0.1.0`) vs `server.js` (`0.1.1`); a few UI controls remain `32–40px` despite Gate 4 note.

### Medium
7. **Workspace/lockfile/test-import hygiene** — no `"workspaces"`, dual `bun.lock` files, mixed `npm`/`bun` scripts, `core.test.ts` mixes `src/` with `server/extractors.js` importing stale `dist/`.
8. **Monolithic files & observability** — `server.js` (645 lines), `server/extractors.js` (473 lines), `src/App.tsx` (852 lines); in-memory rate limiter resets on cold start; missing `firestore.indexes.json`, `X-Request-Id`, structured logs, `SIGTERM` handler, 500 JSON fallback, and HTML vs `/assets/*` cache headers.
9. **Domain & multi-TZ gaps** — `DEFAULT_TIME_ZONE` hardcoded to `America/New_York` (never stored per user/receipt); `buildCacheKey` doesn't normalize leading zeros on `warehouseId`; `promoStart` unused; duplicated date/round helpers.
10. **PWA & Accessibility gaps** — single combined SVG icon (no 192/512 PNGs, no `apple-touch-icon`, no service worker); legal modal lacks `role="dialog"` / `Escape` / focus trap; inputs lack `htmlFor`/`id`; `window.confirm()` degrades in WebViews.
11. **Missing Step 2 seams** — no `PriceProvider`, `Notifier`, `MAX_DAILY_APIFY_ITEMS=0` kill-switch, `priceWarehouseNumber` check, `alerts` dedupe IDs, `timingSafeEqual` cron auth, or Firestore run-lease lock.

## Recommended Refactor Order

### (a) Before Step 2 — Take `C+` → `A-`
1. Fix `server.js` data integrity: `db.runTransaction` + full/hashed `uid` in `POST /receipts` (`409` on owner mismatch); transactional `PATCH`/`DELETE`; cascade `alerts` deletes; `.limit(400)` loop + `auth/user-not-found` in `DELETE /me`.
2. Add `firestore.indexes.json` + `.orderBy(...)` queries + `truncated`/pagination on `/me/export`.
3. Unify workspace/lockfile/test imports (`core.test.ts` importing source consistently), add `ci.yml`, trim `.gcloudignore`.
4. Reconcile `types.ts`, `firebase-blueprint.json`, `firestore.rules` comments, `package.json` version, and rewrite `docs/architecture.md` to match Vite + React + Express reality; add `warehouseId` leading-zero normalization + user `timeZone`.
5. Decompose `server.js` & `server/extractors.js` into `server/{middleware,routes,services,extractors}/` with structured JSON logs, `X-Request-Id`, `SIGTERM`, 500 JSON fallback, and asset cache headers.

### (b) During Step 2
- Persistent Firestore `rateLimits/` & `apifyUsage/{YYYY-MM-DD}` ledger.
- `PriceProvider` (`vant47` → `sunny_eternity` fallback, `priceWarehouseNumber` verify, `MAX_DAILY_APIFY_ITEMS=0` kill-switch) + `priceCache` / `priceHistory`.
- `Notifier` (Resend + RFC 8058 `List-Unsubscribe-Post` + signed `/unsubscribe` + dedupe doc IDs).
- `POST /api/v1/jobs/check-prices` (`timingSafeEqual` + `jobRuns/{YYYY-MM-DD}` lease) + `.github/workflows/daily-price-check.yml`.
- Split `src/App.tsx` into views/components; wire `PATCH /tracked-items/:id` (claim/dismiss/edit + `claimInstructions`) and `defaultWarehouseId`/`defaultZip`; Firestore Emulator integration tests.

### (c) Before Public Launch / Step 3
- Real client routing (`/privacy`, `/terms`, `/unsubscribe`), `AuthAdapter` + env-driven Firebase config, strict CORS allow-list for Capacitor/Tauri.
- PNG manifest icons + `apple-touch-icon` + service worker; `htmlFor`/`id`, dialog `aria`/focus/`Escape`, 44px on remaining buttons, replace `window.confirm()`.
- Gate 5 items: paid/ZDR AI key, Apify ToS decision, `Tesseract.js` auto-redaction, Secret Manager migration.
