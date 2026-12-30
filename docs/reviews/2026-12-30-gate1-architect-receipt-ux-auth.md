# Gate 1 Architect Review — Auto-Redaction, Crop-First UX, Signed-Out Preview & Parser Fixes

- **Date:** 2026-12-30
- **Scope:** `src/components/ReceiptCropper.tsx`, `src/App.tsx`, `server/routes/receipts.js`, `server/extractors/{paste,vision}.js`, `server/middleware/auth.js`, `packages/core/src/{pii,schemas}.ts`, `firestore.rules`, Gate 5 review.
- **Input:** Real Costco receipt layout analysis (no membership #, phone #, card digits, or AID/App# stored or repeated).

## 1. Auto-Redaction & On-Device OCR
- **Decision: Hybrid (`tesseract.js` WASM on-device first; redacted-only AI fallback).**
  - Zero image upload by default (`$0`), lazy-loaded `tesseract.js` (`eng` fast model, IndexedDB cached), downscaled canvas `<=1400px` grayscale + contrast stretch, immediate `worker.terminate()` and zeroed canvas dimensions to protect iOS Safari RAM.
  - Auto-place padded opaque boxes over: `OM Member` / `Exec Member` / `Member` / `MBR` line, phone/address header noise, DOB/`KEYED` line, and a **full-width curtain covering everything below `TOTAL`**.
  - Extract warehouse `#` (above `Member`) and purchase date (even if below `TOTAL`) **locally in memory before blacking out pixels**, keeping only the validated `YYYY-MM-DD` string.
  - If `TOTAL` is not detected (tilt/creases/pen marks), place a draggable bottom curtain at ~80% height, warn the user, and keep the confirmation checkbox mandatory before any server upload.

## 2. Crop by Default (`ReceiptCropper.tsx`)
- Remove the mandatory `'mask' | 'crop'` mode toggle. Open with the **live 8-handle crop frame always active** (`>=44×44px` hit targets, `touch-action: none`, `activePointerIdRef` palm lock, `pointercancel` discard).
- Show auto-detected overlays (`Member #`, `DOB`, `Below TOTAL` curtain) as draggable/resizable/removable (`×` pill) labeled boxes.
- Dragging inside the crop interior draws a manual blackout rectangle immediately without switching modes.

## 3. Signed-Out Preview & "Just Enter Email"
- **Zero-login preview:** Remove `ensureSignedIn()` from Paste/Type/Manual parsing and on-device OCR preview. Move `parsePastedReceiptText` to `packages/core/src/paste.ts` so everything parses locally for free. Keep login **only** when saving to track prices (or opting into server AI scan). Do **not** expose an unauthenticated image `/parse` endpoint.
- **"Just email" option:** Use **Firebase Auth Email Link** (passwordless `sendSignInLinkToEmail` / `signInWithEmailLink`) alongside **Continue with Google** — sets `email_verified: true` automatically, works with existing `requireAuth` and `5/5` `firestore.rules`, and avoids custom passwords/JWTs.
  - Caveat: verify Email Link is enabled in Firebase Console; note Firebase's low-quota built-in sender for beta; add 60s resend cooldown + neutral copy + Email Enumeration Protection.
  - Persist **only** the sanitized `ParsedReceiptDraft` + `idempotencyKey` + `savedAt` (never raw photo/OCR/`pastedText`) in `localStorage` (60-min TTL) so mobile email links opening a new tab restore seamlessly.

## 4. Parser & PII Bugs Found From Real Receipt Layout
1. `paste.js`: Header `#380` without `WHSE`/`WAREHOUSE` keyword is missed.
2. `paste.js`: Date regex runs *before* PII check (`DOB`/`KEYED` can hijack `purchaseDate`).
3. `paste.js`: `**** TOTAL` missed (regex lacks leading `*`); should set `inFooter=true` so items stop and only date is scanned below `TOTAL`.
4. `paste.js`: `^\d{4,10}\s+\/\d{4,10}` coupon guard missing if OCR drops `-`; multi-qty/dup-line coupons need safe distribution.
5. `paste.js`: Strip leading/trailing `*+` in item names (e.g., `**KS BATH**`).
6. `paste.js`: Merge identical `(itemNumber, unitPricePaid, taxable)` duplicate lines (`qty += 1`) after coupon pass so quotas/alerts aren't doubled.
7. `paste.js`: Local liquor/CRV tax sub-lines (`CITY LIQUOR`, `COUNTY LIQUO`) can trigger false subtotal mismatch warnings.
8. `pii.ts`: Add `BIRTH`/`DOB`/`KEYED`/`APP#` matchers and `(?:OM|EXEC|GOLD\s+STAR)\s+` prefix + spaced digit handling.

## 5. Phased Build Order
1. **Phase 1:** Move `paste.js` -> `packages/core/src/paste.ts`, fix all 8 parser/PII bugs + add sanitized unit tests.
2. **Phase 2:** Remove login wall from preview (`Paste`/`Manual`/on-device flow) + 60-min sanitized `localStorage` draft restore.
3. **Phase 3:** Rebuild `ReceiptCropper.tsx` with always-on 8-handle crop + lazy `tesseract.js` auto-redaction (`Member #`, `DOB`, `Below TOTAL` curtain) + local date/warehouse extraction.
4. **Phase 4:** Add Firebase Auth Email Link ("Email me a sign-in link") alongside Google Sign-In at save time.
