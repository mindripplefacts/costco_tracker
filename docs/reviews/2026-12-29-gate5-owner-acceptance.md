# Gate 5 — Owner Risk Acceptance Addendum (Private Beta)

- **Date:** 2026-12-29
- **Reference:** [`2026-12-28-gate5-privacy-legal.md`](./2026-12-28-gate5-privacy-legal.md)
- **Scope:** Private testing phase (single owner / small invite beta)

## Explicit Owner Decisions

| ID | Risk | Owner Decision | Scope & Guardrails |
|---|---|---|---|
| **C1** | Google Gemini AI Studio free-tier terms allow model training / human review on uploaded images | **ACCEPTED for private testing only** | Keep dynamic AI processor & training disclosure in [ReceiptCropper.tsx](../../src/components/ReceiptCropper.tsx) and `/api/v1/health`; keep manual-redaction warning + zero-mask checkbox; keep Paste/Type as zero-image default. **Still BLOCKED for public/Reddit launch** until switched to paid no-training Gemini API or OpenRouter ZDR. |
| **C2** | `vant47~costco-scraper` queries Costco's internal `gdx-api.costco.com` (no SLA/indemnity; ToS & blocking risk) | **ACCEPTED for free-tier private beta** | Keep `PriceProvider` decoupled (`vant47` primary, `sunny_eternity` fallback), enforce `MAX_DAILY_APIFY_ITEMS=0` kill-switch by default, cap monthly estimated spend at `$4.00/mo` (buffer inside Apify's free `$5/mo` credit), and do not deploy direct `costco.com` scraping in production. Re-evaluate before any public Reddit launch. |

## Conditions Still Required Before Public / Reddit Launch
1. Paid no-training Gemini API (`GEMINI_PAID_TIER=true`) or OpenRouter ZDR.
2. Public support/privacy contact email for DSAR/takedown requests.
3. On-device `Tesseract.js` auto-redaction + barcode contrast mask.
4. Commercial/licensed price-data review or updated owner risk sign-off for multi-user scale.
