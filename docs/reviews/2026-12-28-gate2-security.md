# Gate 2 — Security Review

- **Date:** 2026-12-28
- **Scope:** [docs/architecture.md](../architecture.md), `server.js`, `server/extractors.js`, `packages/core/src/*`, `src/*`, `firestore.rules`, `firebase-blueprint.json`, `.github/workflows/price-spike.yml`, `.gitignore`, `.gcloudignore`
- **Firestore Rules Independent Audit Score:** **5 / 5** (zero critical/major findings; released to `cloud.firestore/costco-tracker-db`)
- **Verdict:** **`PASS WITH FIXES`** (**0 Critical**, 3 High fixed, 9 Medium mostly fixed, residual Starter Tier secret note tracked)

## Findings by Severity

### High (All Fixed)
1. **GitHub Actions shell injection with `APIFY_API_TOKEN` in scope** (`.github/workflows/price-spike.yml`) — `${{ inputs.* }}` interpolated directly in bash `run:`.
2. **Polynomial ReDoS in `pii.ts` & `extractors.js`** — benchmarked up to **1,394 ms** per 20KB line in Node.js (`KEYWORD_VALUE_RE`, `MASKED_CARD_RE`, `discountMatch`).
3. **Upstream API error body leakage & unchecked revoked tokens** (`server.js`, `server/extractors.js`).

### Medium (Addressed)
4. In-memory rate limiter memory leak, `NaN` fail-open, and unthrottled `pastedText` route.
5. PII scrubbing gaps (missing email/phone/multi-word cashier name, `OP#` boundary bug, stateful `/g` regex `.test()`, filter ordering).
6. Missing `decoded.email_verified === true` gate on API endpoints.
7. `ReceiptCropper` unmasked upload risk + silent thin-drag drop (`h > 0.01`) + float `fillRect` edges.
8. Missing CSP, HSTS, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, and `Cache-Control: no-store`.
9. Global `6mb` JSON body limit instead of route-scoped post-auth limit.
10. Missing `.strict()` on Zod schemas, invalid calendar dates, arbitrary status transitions, unvalidated `:id` params.
11. GitHub Actions missing `permissions: contents: read`, SHA pinning, `persist-credentials: false`, `retention-days`.
12. Starter Tier secret storage limitation (no Secret Manager without billing).

## Fixes Made
- **Workflow:** Passed all inputs via `env:`, added bash regex checks, `permissions: contents: read`, SHA-pinned actions, `persist-credentials: false`, `retention-days: 7`, and `concurrency:` guard in [price-spike.yml](../../.github/workflows/price-spike.yml).
- **ReDoS & PII:** Rewrote [pii.ts](../../packages/core/src/pii.ts) with bounded/non-backtracking patterns, `MAX_LINE_LEN = 240`, email/phone/multi-word name scrubbing, and non-global `.test()` regexes; replaced broad `discountMatch` regex with linear checks in [extractors.js](../../server/extractors.js). Verified via regression test (`< 100 ms` on 20KB adversarial inputs).
- **Auth & Headers:** Added `verifyIdToken(idToken, true)`, enforced `email_verified === true` (`403`), added CSP/HSTS/Permissions-Policy/COOP/`no-store`, route-scoped `6mb` parser, JSON error handler, and sanitized error responses in [server.js](../../server.js).
- **Rate limits & Validation:** Hardened `parsePositiveInt`, added `MAX_PASTE_PER_DAY` + `GLOBAL_MAX_SCANS_PER_DAY` + eviction + quota refund, added `.strict()` + `DOC_ID_RE` + valid status transitions, and removed dead PII-logging `handleFirestoreError` in [src/lib/firebase.ts](../../src/lib/firebase.ts).
- **Ignore files:** Added key/cred patterns to [.gitignore](../../.gitignore) and excluded tests/docs/rules from [.gcloudignore](../../.gcloudignore).

## Risks Accepted / Tracked
- **Starter Tier Secret Storage:** Because Secret Manager requires billing, any AI/Apify keys set on Cloud Run Starter Tier sit as env vars until upgrade. Keep strict provider spend caps or attach billing (with \$5 budget alert) before adding external users.
- **In-memory rate counter** resets on cold start (acceptable on `--max=1` private beta; migrate to Firestore atomic counter before scaling).
- Confirm HTTP referrer & API restrictions on the public Firebase Web API key in Google Cloud Console.
