# Mandatory Review Pipeline

Every change must pass the applicable review gates **before** it is considered done or released. Each gate produces a dated report in `docs/reviews/` formatted as:

```text
docs/reviews/YYYY-MM-DD-<gate>-<scope>.md
```

## Gates

| # | Gate | Focus | Required When | Release Rule |
| --- | --- | --- | --- | --- |
| **1** | **Architect review** | Design, data model, API contracts, scalability, fit with target architecture | Design, schema, or API changes | No unresolved Critical/High |
| **2** | **Security review** | Auth, Firestore rules, secrets handling, injection, rate limits, abuse paths | Auth, data, or endpoint changes | No unresolved Critical/High; Firestore rules **>= 4/5** on independent audit before deploy |
| **3** | **QA** | Automated tests (unit + integration) and edge cases: OCR errors, instant-savings lines, multi-quantity, expired windows, scraper failures, duplicate alerts | Every feature | No failing tests; no unresolved Critical/High |
| **4** | **UAT** | Real-user walkthrough on **Pixel (Android Chrome)** and **iPad (Safari)**: upload receipt, confirm items, receive drop alert, follow claim guide | Anything user-facing | Critical/High UX blockers fixed or explicitly accepted |
| **5** | **Privacy & legal review** | PII handling, receipt image retention, scraping/ToS exposure, data deletion | Data collection or price sources change | No unresolved Critical/High |
| **6** | **Cost & reliability review** | Apify spend vs. caps, fallback behavior when scraper fails/returns empty, alert delivery failures, monitoring | Price pipeline changes | No unresolved Critical/High |

## Rules
- At least **one pass** of each applicable gate per change.
- **Critical** or **High** findings block release until fixed or explicitly accepted by the project owner in writing.
- Every report records:
  1. **Scope & date**
  2. **Findings by severity** (`Critical` / `High` / `Medium` / `Low`)
  3. **Fixes made**
  4. **Risks accepted** (with owner sign-off when applicable)
  5. **Gate verdict** (`PASS`, `PASS WITH FIXES`, or `BLOCKED`)
