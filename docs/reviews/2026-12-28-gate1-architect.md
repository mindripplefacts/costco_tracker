# Gate 1 — Architect Review

- **Date:** 2026-12-28
- **Scope:** [docs/architecture.md](../architecture.md) and live Step 1 implementation (`packages/core`, `server.js`, `server/extractors.js`, `src/`, `firestore.rules`, `firebase-blueprint.json`, `.github/workflows/price-spike.yml`)
- **Verdict:** **`PASS WITH FIXES`** (P0/P1 technical fixes applied; Step 2/3 items tracked below)

## Findings by Severity

### P0
1. **No upstream fetch timeout on Vision AI calls** (`server/extractors.js`) — could starve `--max=1` Cloud Run instance.
2. **Error leakage in parse responses/logs** (`server/extractors.js`, `server.js`) — raw upstream error bodies and `JSON.parse` snippets forwarded.
3. **Unbounded in-memory rate limiter + un-enforced `cohortStatus`** (`server.js`) — missing eviction, quota burned on failures, no global daily scan cap.
4. **PII false positives & overly broad discount regex** (`packages/core/src/pii.ts`, `server/extractors.js`) — dropped items containing `CHIP`/`CARD`, misparsed `/` in product names as discounts.

### P1
5. Arbitrary `.limit()` ordering before JS sort on `receipts`/`trackedItems` (`server.js`).
6. `isExpired` conflated expired promo with expired 30-day purchase window; UTC vs. local TZ bugs; invalid calendar dates rolled over silently (`packages/core/src/eligibility.ts`).
7. Zod validation gaps: missing `.strict()`, `itemNumber` truncated before length check, `instantSavingsPerUnit > unitPricePaid`, no `idempotencyKey`, client-settable `drop_found` status.
8. `ReceiptCropper` performance/scaling: redrew full image on every drag frame, `MAX_DIM=1600` compressed tall receipts to ~320px wide, no `pointerId` lock.
9. Unused `firebase/firestore` client SDK import bloated mobile bundle; no `VITE_API_BASE_URL` hook for future Capacitor/Tauri wrappers.
10. Global `6mb` JSON body limit, no JSON error handler, and GitHub Actions bash input injection.

## Fixes Made
- Added `AbortSignal.timeout(25000)`, thought-part filtering, and sanitized `ExtractorError` responses in [server/extractors.js](../../server/extractors.js).
- Added route-scoped `6mb` JSON parser (`64kb` global), JSON error middleware, `trust proxy`, `cohortStatus === 'paused'` enforcement, global daily scan cap, stale-day eviction, quota refund on upstream failure, idempotency key on `POST /api/v1/receipts`, cascading deletes (`DELETE /api/v1/receipts/:id`, `DELETE /api/v1/me`), and `GET /api/v1/me/export` in [server.js](../../server.js).
- Fixed `eligibility.ts` (calendar validation, `America/New_York` TZ default, `promoEnd` separated from 30-day expiry, `isUrgent` gated on active drop, `roundMoney`), `schemas.ts` (`.strict()`, length-before-truncate, savings bound, valid date range), and `pii.ts` (linear-time, context-aware keywords).
- Upgraded [ReceiptCropper.tsx](../../src/components/ReceiptCropper.tsx) (offscreen base canvas, `rAF`, `pointerId` lock, width-based tall-receipt scaling `1200x4096`).
- Removed unused `firebase/firestore` import in [src/lib/firebase.ts](../../src/lib/firebase.ts), added `VITE_API_BASE_URL` + request timeout in [src/lib/api.ts](../../src/lib/api.ts), and hardened [vite.config.ts](../../vite.config.ts) & [price-spike.yml](../../.github/workflows/price-spike.yml).

## Deferred / Tracked for Step 2–3
- Firestore-backed persistent rate counters + `firestore.indexes.json` composite indexes.
- `AuthAdapter` abstraction + strict CORS allow-list for future Capacitor/Tauri native wrappers.
- Confirm Costco.com regional pricing policy (`online__online__<sku>` vs. ZIP-scoped) during Step 2.
- Align `docs/architecture.md` stack wording (Vite+React+Express rather than Next.js App Router).
- Standardize on single lockfile (`package-lock.json` or Bun Dockerfile) before scaling CI.
