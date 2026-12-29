# Gate 5 — Privacy & Legal Review

- **Date:** 2026-12-28
- **Scope:** [docs/architecture.md](../architecture.md), `scripts/price_spike.py`, `server.js`, `server/extractors.js`, `packages/core/src/pii.ts`, `src/components/ReceiptCropper.tsx`, `src/App.tsx`, `firestore.rules`, `firebase-blueprint.json`
- **Verdict:** **`BLOCKED` for public Reddit launch / unpaid Gemini Free Tier photo scanning** · **`PASS WITH FIXES`** for single-owner private testing (Paste/Type/Manual modes or paid/ZDR AI key only).

## Critical Findings (Require Owner Decision Before Public Launch)

### C1 — Gemini AI Studio Free Tier Allows Model Training & Human Review on Uploaded Images
- **Risk:** Unpaid Gemini API requests may be retained and used to improve Google's models. Even with manual redaction, accidental unmasked receipt details carry misrepresentation exposure if marketed as "never retained."
- **Technical Mitigation Made:** UI now discloses the active AI processor and training policy dynamically (via `/api/v1/health`), states explicitly **"Manual redaction only in this version"**, recommends Paste/Type for zero-image privacy, and requires a confirmation checkbox if submitting with 0 blackout masks. OpenRouter adapter updated to `provider: { data_collection: 'deny', zdr: true, allow_fallbacks: false }`.
- **Action Required Before External Users:** Switch to a **paid/no-training Gemini API key** (`GEMINI_PAID_TIER=true`) or **OpenRouter ZDR** before enabling photo uploads for Reddit/public users.

### C2 — Third-Party Apify Scraper (`vant47~costco-scraper`) Hits Internal `gdx-api.costco.com`
- **Risk:** Spike output proved `vant47~costco-scraper` queries Costco's undocumented internal summary API under the hood. No SLA/indemnity; carries ToS, IP-blocking, deprecation, and potential cease-and-desist exposure (amplified on Reddit).
- **Mitigation:** Keep `PriceProvider` decoupled and include a hard `MAX_DAILY_APIFY_ITEMS=0` kill-switch env var in Step 2. Record explicit owner risk acceptance before running automated multi-user tracking.

## High Findings (Fixed or Scheduled)
- **H1 — Missing AI disclosure & manual-redaction warning:** Fixed in [ReceiptCropper.tsx](../../src/components/ReceiptCropper.tsx) & [App.tsx](../../src/App.tsx) (plus zero-mask checkbox).
- **H2 — OpenRouter lacked `zdr: true`:** Fixed in [extractors.js](../../server/extractors.js).
- **H3 — No cascading account deletion / data export:** Added `DELETE /api/v1/me` (cascades `trackedItems`, `receipts`, `alerts`, `users`, and Firebase Auth user), `DELETE /api/v1/receipts/:id`, `GET /api/v1/me/export`, and **Account & privacy** UI in [App.tsx](../../src/App.tsx).
- **H4 — Missing Privacy Policy & Terms of Use:** Added Privacy Policy & Terms summaries modal in [App.tsx](../../src/App.tsx). *(Full standalone `/privacy` & `/terms` pages + contact email recommended before Google OAuth public verification.)*
- **H5 — Missing Costco non-affiliation disclaimer:** Added visible footer disclaimer + removed `"PriceGuard"` / `"PriceTrack"` branding inconsistency.
- **H6 — Direct `costco.com` scraper spoofs mobile UA / ignores `429` backoff:** Documented; do not deploy direct `costco.com` polling in production without honoring `robots.txt` / backoff.
- **H7 — Manual redaction residual risk:** Keep `Tesseract.js` auto-redaction + barcode contrast mask queued before public Reddit launch.

## Medium Findings Fixed
- Email alerts changed from opt-out (`true`) to **explicit opt-in (`false`)** with Settings toggle.
- `handleFirestoreError` PII-logging helper removed from [src/lib/firebase.ts](../../src/lib/firebase.ts).
- Upstream error bodies stripped from Cloud Run logs & client responses.
- `selectedFile` cleared immediately after parse completes.
- Header no longer displays email prefix (`Account` button instead).
- Claim instructions softened (`5–10 business days`, estimate-only/discretion disclaimer) and timezone corrected to `America/New_York`.
- `pii.ts` extended with email/phone/multi-word-name scrubbing, and `itemNumber` tightened to 4–10 digits (preventing 11–12 digit membership #s).

## Pending Owner Decisions / Risk Acceptance
1. **Before photo scanning for real users:** Confirm paid no-training **Gemini API** (using Google AI Pro \$10/mo credit) **or** **OpenRouter ZDR**.
2. **Before automated Step 2 price checks:** Explicitly accept (or replace) the **Apify `gdx-api` ToS / cease-and-desist risk** for private beta, and keep the kill-switch enabled.
3. **Before public Reddit launch:** Provide a support/privacy contact email for DSAR/takedown requests, host full `/privacy` & `/terms` pages, and ship `Tesseract.js` auto-redaction.
