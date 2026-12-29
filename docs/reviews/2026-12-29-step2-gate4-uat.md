# Step 2 Gate 4 — Live UAT Report (`v0.3.0`)

- **Date:** 2026-12-29
- **Environment:** `https://costco-tracker-226626370412.us-east1.run.app` (revision `costco-tracker-00005-bz8`)
- **Viewports Tested:** iPhone SE (`375×667`), iPhone (`390×844`), Pixel (`412×915`), iPad (`820×1180`)
- **Verdict:** **`PASS`** (0 horizontal overflow, 0 clipping, 0 console errors; signed-in flows & real receipt/alert E2E pending owner sign-in test)

## Viewport Matrix

| Viewport | Overflow | Header | Bottom Nav | Footer & Links | Result |
|---|---|---|---|---|---|
| iPhone SE `375×667` | `0 px` | Single-line, `Sign in` `86×44`, unclipped | Visible (`180×62` each) | Disclaimer + `Privacy Policy` (`84.5×44`) / `Terms` (`80.8×44`) | `PASS` |
| iPhone `390×844` | `0 px` | Single-line, `Sign in` `86×44`, unclipped | Visible (`187.5×62` each) | Clean | `PASS` |
| Pixel `412×915` | `0 px` | Single-line, `Sign in` `86×44`, unclipped | Visible (`198.5×62` each) | Clean | `PASS` |
| iPad `820×1180` | `0 px` | Single-line, `Sign in with Google` `158×44`, unclipped | Visible (`384×62` each) | Clean | `PASS` |

## Functional Checks (iPhone `390×844`)
- **Sample receipt (`Try sample receipt`):** Populated all 6 lines cleanly with zero errors.
- **Tracked tab (signed out):** Rendered `Your tracked items`, `+ Add receipt` (`104.6×44`), and `Sign in with Google` prompt (`170.7×44`) with `0 px` overflow.
- **Privacy Policy dialog:** Rendered centered (`358×574`), explicitly disclosed Resend + one-click unsubscribe links, and dismissed cleanly on `Escape`.
- **Console errors:** `0` across all viewports and steps.

## Next Manual Owner Check
Sign in on your iPad (Safari) and Pixel (Android Chrome) to verify:
1. Save a receipt (Paste/Type or redacted photo).
2. On **Tracked**, test receipt grouping, filter pills, `Edit`, `Dismiss`, `Restore`, `Claim guide`, and `Mark claimed`.
3. Under **Account**, save your default warehouse `#` and ZIP code and opt into email alerts when ready to enable live checks.
