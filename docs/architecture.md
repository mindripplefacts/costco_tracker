# Architecture — Receipt Price Tracker (Costco 30-Day Price Adjustments)

- **Status:** Step 1 live on Cloud Run (`costco-tracker`, `us-east1`, Starter Tier) · Pre-Step 2 structural refactor (`v0.2.0`)
- **Primary Devices:** **Pixel (Android Chrome)**, **iPad (Safari)**, **iPhone (Safari)**, plus desktop browsers — installable PWA today; future native wrappers via **Capacitor** (iOS/iPadOS/Android) and **Tauri** (macOS/Windows) using the same `/api/v1/*` API and `@costco-tracker/core` package.
- **Last Reconciled:** 2026-12-29

---

## 1. System Architecture (As-Built)

```mermaid
flowchart TD
    subgraph Clients["Clients (Mobile-First, Cross-Platform)"]
        Mobile["iPhone / Pixel / iPad PWA"]
        Desktop["macOS / Windows Browsers"]
        Native["Future: Capacitor & Tauri (CORS Allow-List Ready)"]
    end

    subgraph CloudRun["Google Cloud Run (us-east1, HTTPS / TLS 1.3)"]
        SPA["Vite 6 + React 19 + Tailwind v4 SPA (dist/)"]
        API["Express 4 REST API (/api/v1/*)"]
    end

    subgraph Core["Shared Domain Package (packages/core)"]
        Rules["30-Day & Promo Eligibility (Multi-TZ)"]
        Schemas["Strict Zod Allow-Lists & PII Scrubber"]
        Types["Shared Types (User, Receipt, Item, Cache, History, Alert)"]
    end

    subgraph Firebase["Firebase (Starter Tier / Free Tier)"]
        Auth["Firebase Auth (Google Sign-In, Verified Email)"]
        DB["Firestore Enterprise: costco-tracker-db (Server-Authoritative)"]
    end

    subgraph Adapters["Swappable External Adapters"]
        Vision["Vision Extractors: Gemini | OpenRouter ZDR"]
        Paste["Deterministic Linear-Time Paste Parser"]
        Price["Step 2: Apify vant47~costco-scraper (fallback: sunny_eternity)"]
        Email["Step 2: Resend Email Alerts (Opt-In + Unsubscribe)"]
    end

    Mobile --> SPA
    Desktop --> SPA
    Native --> API
    SPA --> API
    API --> Core
    API --> Auth
    API --> DB
    API --> Vision
    API --> Paste
    API -.->|"Step 2 Cron"| Price
    API -.->|"Step 2 Alerts"| Email
```

---

## 2. Verified Price-Data Spike Results (Dec 28, 2026)

- **Apex `#1206` (`27523`), 12 sample items via `vant47~costco-scraper`:**
  - **12 / 12 (100%) matched**, **12 / 12 true warehouse prices**, **11 / 12 online prices** (rotisserie chicken warehouse-only → `null`), **1 / 12 active Instant Savings with ISO dates** (`1922924` Brita `$8` off `12/21/26–1/18/27`), **17.33s total** (**1.44s/item** batched).
  - **Channel separation proven:** 10 of 12 items differ by `$0.20–$10.00` between warehouse and Costco.com online.
  - **Direct `costco.com/p/-/<item#>`:** `2/12` returned `200 OK` (online only); remaining `10/12` hit `HTTP 429` from datacenter IP.
  - **ToS Risk (Gate 5 C2):** `vant47` calls `gdx-api.costco.com` under the hood. Step 2 must include a `MAX_DAILY_APIFY_ITEMS=0` kill-switch and owner risk acceptance.

---

## 3. Repository Layout

```text
costco_tracker/
├── package.json                  # npm workspaces (version 0.2.0, Node >= 22)
├── packages/core/                # Pure TS domain package (only dep: zod)
│   ├── src/{types,pii,schemas,eligibility,index}.ts
│   └── tests/core.test.ts        # Runs against built dist/ + paste extractor
├── server.js                     # Slim Express entrypoint (headers, CORS, caching, SIGTERM)
├── server/
│   ├── firebase.js               # Admin SDK + Firestore Enterprise singleton
│   ├── logger.js                 # Structured JSON logger + X-Request-Id
│   ├── middleware/{security,auth,rateLimit}.js
│   ├── services/firestoreOps.js  # Bounded batch delete & alert cascade helpers
│   ├── extractors/{paste,vision,index}.js
│   └── routes/{health,me,receipts,items}.js
├── src/                          # Vite 6 + React 19 + Tailwind v4 PWA
│   ├── App.tsx                   # Views + /privacy & /terms History routing + Settings
│   ├── components/{ReceiptCropper,ReviewItems}.tsx
│   └── lib/{firebase,api}.ts     # Auth-only Firebase SDK + typed REST client
├── firestore.rules               # Audited 5/5 (server-only mutations; default deny)
├── firestore.indexes.json        # Composite indexes for ordered & cascading queries
├── firebase-blueprint.json       # Aligned nullable/enum data model blueprint
├── scripts/price_spike.py        # Day 1-2 Apify & direct feasibility spike
├── docs/
│   ├── architecture.md           # This file
│   └── reviews/                  # Mandatory 6-gate dated review reports
└── .github/workflows/
    ├── ci.yml                    # Build, typecheck, syntax check, unit tests
    └── price-spike.yml           # SHA-pinned manual Apify spike workflow
```

---

## 4. API Contract (`/api/v1/*`)

All routes except `/health` require `Authorization: Bearer <Firebase ID Token>` (`checkRevoked: true`, `email_verified === true`).

| Method & Path | Status | Notes |
| --- | --- | --- |
| `GET /api/v1/health` | Live | Returns `ok`, `version`, active AI processor disclosure |
| `GET /api/v1/me` | Live | Fetches/creates `UserProfile` (`emailAlertsEnabled: false` opt-in) |
| `PATCH /api/v1/me` | Live | Transactional update (`defaultWarehouseId`, `defaultZip`, `timeZone`, `emailAlertsEnabled`) |
| `GET /api/v1/me/export` | Live | CCPA/GDPR JSON export with explicit `truncated` flags |
| `DELETE /api/v1/me` | Live | Bounded cascading delete (`alerts`, `trackedItems`, `receipts`, `users`, Firebase Auth) |
| `POST /api/v1/receipts/parse` | Live | Route-scoped `6mb` limit; in-memory only; rate-limited + global cap + quota refund |
| `POST /api/v1/receipts` | Live | Transactional save (`SHA-256(uid)` idempotency key, `409` on owner mismatch) |
| `GET /api/v1/receipts` | Live | Ordered by `purchaseDate desc` (composite index) |
| `DELETE /api/v1/receipts/:id` | Live | Cascades linked `alerts` + `trackedItems` |
| `GET /api/v1/tracked-items` | Live | Ordered by `claimDeadline asc` (composite index) |
| `PATCH /api/v1/tracked-items/:id` | Live | Transactional edit; locked pricing on `claimed`/`expired` |
| `DELETE /api/v1/tracked-items/:id` | Live | Transactional parent `itemCount` update / empty receipt cleanup + alert cascade |
| `POST /api/v1/jobs/check-prices` | Step 2 | `X-Cron-Secret` (`timingSafeEqual`), Firestore run-lease lock, Apify + Resend |
| `GET /api/v1/alerts` | Step 2 | Owner-only alert history |

---

## 5. Firestore Collections & Security

All client writes are **denied** in [firestore.rules](../firestore.rules) — mutations happen exclusively through the verified Express Admin SDK backend.

- **`users/{userId}`**: owner `get` only. Fields: `uid`, `email`, `defaultWarehouseId`, `defaultZip`, `timeZone`, `emailAlertsEnabled`, `cohortStatus`, `createdAt`, `updatedAt`.
- **`receipts/{receiptId}`**: owner `get`/`list` (`ownerId == auth.uid`). Zero images stored.
- **`trackedItems/{itemId}`**: owner `get`/`list` (`ownerId == auth.uid`). `itemNumber` strictly 4–10 digits; channel-separated `warehouseId`.
- **`priceCache/{cacheKey}`** & **`priceHistory/{obsId}`**: **all client reads/writes denied** (server-only).
- **`alerts/{alertId}`**: owner `get`/`list` (`ownerId == auth.uid`); server-only writes with `dedupeKey`.

---

## 6. Privacy, Security & Compliance Posture

- **v1 Receipt Redaction:** Manual touch/stylus blackout + crop canvas (`ReceiptCropper.tsx`) with `pointerId` lock, width-based tall-receipt scaling (`1200×4096`), outward-rounded opaque black boxes, EXIF stripping via fresh JPEG re-encode, explicit **"Manual redaction only"** notice, and zero-mask confirmation checkbox. Automated `Tesseract.js` + barcode masking planned before public Reddit launch.
- **Headers & CORS:** CSP, HSTS, `Permissions-Policy`, COOP (`same-origin-allow-popups`), `Cache-Control: no-store` on `/api/*`, `immutable` on hashed `/assets/*`, `no-cache` on `index.html`, and strict CORS allow-list for future Capacitor/Tauri native origins (`ALLOWED_ORIGINS` env extendable).
- **Mandatory 6-Gate Pipeline:** See [docs/reviews/README.md](./reviews/README.md).
