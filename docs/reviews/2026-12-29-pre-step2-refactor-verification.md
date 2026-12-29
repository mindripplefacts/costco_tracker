# Pre-Step 2 Structural Refactor — Gate 1, 2, and 3 Verification

- **Date:** 2026-12-29
- **Scope:** Full-structure refactor prior to Step 2 (decomposed `server/`, workspace `packages/core`, strict CORS allow-list, transactional writes/deletes, `firestore.indexes.json`, `ci.yml`, reconciled `docs/architecture.md` & `firebase-blueprint.json`, `src/App.tsx` Settings/history/accessibility fixes)
- **Baseline:** Follow-up to [`2026-12-29-gate1-architect-full-structure.md`](./2026-12-29-gate1-architect-full-structure.md) (Grade `C+`)
- **Status:** `PASS WITH MINOR NOTES` (Gate 5 C1/C2 owner decisions still open before public launch / Step 2 live scraping)

## Findings & Fixes Applied in Final Pass

| Severity | Gate | Finding | Resolution |
|---|---|---|---|
| **High** | Gate 3 (QA) | `src/App.tsx` had a premature closing `</div>` above the default warehouse/ZIP block in Settings, breaking JSX balance and layout | Fixed in `src/App.tsx` (removed stray `</div>` at line 810 so inputs and `Save defaults` sit inside the card) |
| **High** | Gate 3 (QA) | `server/routes/items.js` `DELETE /:id` executed `tx.delete(ref)` before `tx.get(siblingsSnap)` inside `db.runTransaction` (Firestore requires all reads before writes; would throw HTTP 500 at runtime) | Caught by independent `firebase-rules-auditor` and fixed by moving `siblingsSnap` read ahead of `tx.delete(ref)`. Audited `me.js`, `receipts.js`, and `items.js` `PATCH` — all other transactions are read-before-write |
| **Medium** | Gate 3 (QA) | `.github/workflows/ci.yml` syntax check only covered 3 files (`server.js`, `server/firebase.js`, `server/logger.js`) | Updated to loop over all `server.js`, `server/*.js`, and `server/*/*.js` (14 files) |
| **Medium** | Gate 1 (Arch) | `firestore.indexes.json` was missing `(ownerId ASC, receiptId ASC)` for explicit indexing of `deleteAlertsForReceipt` and no composite indexes existed on `costco-tracker-db` | Added index to `firestore.indexes.json` and created all 6 composite indexes on `costco-tracker-db` via `gcloud firestore indexes composite create` |
| **Low** | Gate 3 / UAT | Remaining `<44px` tap targets (`Account`, `Sign in`, dismiss `X` buttons, `Try sample receipt`, `+ Add receipt`, `Taxable line`) | Raised to `min-h-[44px]` / `44×44` tap targets in `src/App.tsx` and `src/components/ReviewItems.tsx` |
| **Low** | Gate 2 (Sec) | `firestore.rules` `isAuthenticated()` omits `request.auth.token.email_verified == true` (backend `requireAuth` already enforces it; rules never trust `email` claim and scope strictly to `uid`) | Accepted for v0.2.0 (`4/5` score passes gate); tighten in next rules update alongside Step 2 collections |
| **Low** | Gate 2 (Sec) | Client SDK reads accept unexpired tokens up to 1h (unlike backend `verifyIdToken(idToken, true)` revocation check) | Accepted architectural trade-off while client reads remain enabled |
| **High** | Gate 3 (Deploy) | Unanchored `src/` in `.gcloudignore` stripped `node_modules/*/src/` (e.g. `node_modules/debug/src/index.js`), crashing Cloud Run revision `costco-tracker-00003-tcp` at startup | Anchored root-only paths (`/src/`, `/docs/`, `/scripts/`, etc.) in `.gcloudignore` |

## Gate Results

- **Gate 1 (Architect):** `PASS` — Monolith `server.js` split into `server/{firebase,logger}.js`, `middleware/`, `services/`, `extractors/`, `routes/`. Single workspace lockfile (`bun.lock`) regenerated; duplicate `packages/core/bun.lock` and `server/extractors.js` removed. `docs/architecture.md` and `firebase-blueprint.json` reconciled.
- **Gate 2 (Security):** `PASS` — Independent `firebase-rules-auditor` scored `firestore.rules` **4/5** (0 critical/major/moderate issues; default-deny catch-all, all 6 blueprint collections matched, all client writes denied). Released to `cloud.firestore/costco-tracker-db` (`rulesetName: projects/secure-verve-43zd3/rulesets/680d27b1-ecbc-4db0-a599-159bb731a1f7`).
- **Gate 3 (QA):** `PASS`
  - `npm run build` (`build:core` + `vite build`): passed (`dist/assets/index-CIqyTLxO.js` 439.83 kB, gzip 118.39 kB)
  - `npx tsc --noEmit`: 0 errors
  - `node --check` loop: 14/14 server JS files OK
  - `npm test`: **16/16 pass**, 61 assertions (110 ms; ReDoS 20KB adversarial test 2.64 ms)

## Remaining Open Items (Pre-Existing)

- **Gate 5 C1 (AI Photo Scanning):** Choose paid no-training Gemini API vs. OpenRouter ZDR before enabling external user photo scanning.
- **Gate 5 C2 (Price Source ToS):** Owner risk acceptance for `vant47~costco-scraper` / `gdx-api` during private beta (with `MAX_DAILY_APIFY_ITEMS=0` kill-switch in Step 2).
- **Deferred to Step 2:** Persistent Firestore rate-limit / Apify usage ledger, `PriceProvider` & `Notifier` adapters, `PATCH /tracked-items/:id` UI wiring, splitting `src/App.tsx` into views.
