# Target Architecture — Costco Price-Adjustment Tracker

Status: Proposed (pre-spike).  
Last updated: Dec 28, 2026.  
Primary target: **iPhone (iOS Safari)** & **Android (Chrome)** mobile-first PWA, scaling cleanly to tablets and desktop, with a direct wrapper path to native iOS, Android, iPadOS, macOS, and Windows apps.

---

## 1. High-Level System Architecture

```mermaid
flowchart TD
    subgraph Clients["Clients (Mobile-First, Cross-Platform)"]
        Mobile["iPhone / Android PWA (Primary)"]
        TabletDesk["Tablets & Desktop Browsers"]
        FutureNative["Future: Capacitor (iOS/Android/iPad) & Tauri (Mac/Win)"]
    end

    subgraph Edge["Google Cloud Run (HTTPS / TLS 1.3)"]
        WebApp["Next.js App Router UI"]
        API["Typed REST API (/api/v1/*)"]
        CronEndpoint["Protected Job Route (/api/v1/jobs/check-prices)"]
    end

    subgraph Core["Shared Domain Package (packages/core)"]
        Rules["30-Day & Promo Eligibility Engine"]
        Schemas["Zod Allow-List Schemas & PII Scrubber"]
        Redactor["On-Device Redactor Interface"]
    end

    subgraph AuthDB["Firebase (Starter Tier / Free Tier)"]
        Auth["Firebase Auth (Google Sign-In)"]
        DB["Firestore Enterprise (Per-User + Shared Cache)"]
    end

    subgraph Adapters["Swappable External Adapters"]
        Vision["ReceiptExtractor (Gemini Free -> OpenRouter ZDR)"]
        Apify["PriceProvider: Apify vant47~costco-scraper"]
        CostcoWeb["PriceProvider: costco.com/p/-/<id> JSON-LD"]
        Email["Notifier: Resend Email API"]
    end

    GHA["GitHub Actions Cron (1x/day)"]

    Mobile --> WebApp
    TabletDesk --> WebApp
    FutureNative --> API
    WebApp --> API
    WebApp --> Redactor
    API --> Core
    API --> Auth
    API --> DB
    API --> Vision
    GHA -->|"Signed Secret Header"| CronEndpoint
    CronEndpoint --> Core
    CronEndpoint --> DB
    CronEndpoint --> Apify
    CronEndpoint --> CostcoWeb
    CronEndpoint --> Email
```

### Key Architectural Principles
- **API-first:** All business operations go through `/api/v1/*` authenticated with **Firebase ID tokens** (`Authorization: Bearer <token>`). No client writes directly to privileged collections.
- **Zero-trust privacy:** Raw receipt images never touch disk, Cloud Storage, database, or logs.
- **Strict channel separation:** Warehouse purchases match **warehouse prices only** (returns counter claim); Costco.com orders match **online prices only** (online form claim). No cross-channel matching.
- **Shared cache for multi-user scale:** Price lookups are cached by `(channel, warehouse_id, item_number)` so 100 users buying the same item at the same warehouse trigger **1** daily API lookup, not 100.
- **Zero local dev required:** Entirely cloud-built, cloud-tested, and deployed from GitHub + Cloud Run.

---

## 2. Receipt Intake & On-Device Auto-Redaction Flow

Every user gets **2 input modes** (both mobile-first, touch-only — no stylus required):
1. **Type / Paste In** — manual entry or pasted text from a Costco digital receipt (zero image, zero PII).
2. **Camera Scan** — live rear-camera capture (`capture="environment"`) with local auto-redaction **before** any byte leaves the device.

```mermaid
sequenceDiagram
    actor User
    participant Browser as Mobile Browser (On-Device)
    participant API as Cloud Run (/api/v1/receipts/parse)
    participant AI as Vision AI (Gemini -> OpenRouter ZDR)
    participant DB as Firestore Enterprise

    User->>Browser: Snap photo (guided item frame)
    Note over Browser: Downscale for iOS WebKit canvas limits
    Browser->>Browser: Tesseract.js WASM OCR (~1-3s, zero network)
    Browser->>Browser: Auto-mask PII lines & barcode strips
    Browser-->>User: Show redacted preview (tap/drag to adjust)
    User->>Browser: Confirm "Scan Items"
    Note over Browser: Flatten to fresh JPEG canvas (destroys masked pixels + strips EXIF)
    Browser->>API: POST redacted JPEG (HTTPS TLS 1.3 + Bearer ID Token)
    API->>AI: Forward image buffer in memory only
    AI-->>API: Structured line items JSON
    Note over API: Discard image buffer immediately (zero storage/logging)
    API->>API: Strict Zod allow-list + PII regex scrubber
    API-->>User: Confirm / edit extracted items screen
    User->>API: Save confirmed receipt (POST /api/v1/receipts)
    API->>DB: Store sanitized items only (no image)
```

### Auto-Redaction Rules (Client-Side)
- **Kept:** Item numbers, product names, quantities, prices, tax flags, instant-savings lines (negative amounts linked to parent item), `WHSE #`, purchase date.
- **Auto-blacked out:**
  - `MEMBER`, `MBR`, standalone 11–12 digit numbers
  - `VISA`, `MASTERCARD`, `AMEX`, `DEBIT`, `CHIP`, `CONTACTLESS`, `AUTH`, `APPR`, `AID`, `TVR`, `IAD`, `TSI`, `ARC`, `SEQ`, `REF`, `ACCT`, `CARD`, `XXXX` / `****`
  - `OPERATOR`, `OP#`, `TERM`, `TRAN`
  - Horizontal dense-bar contrast strips (Costco member & receipt barcodes)
- **iOS WebKit safeguard:** Resize photos to max `1600px`–`2000px` longest edge before creating canvas buffers to avoid iOS Safari memory crashes on 48MP camera images.
- **Future native upgrade:** Swap `Tesseract.js` for **Apple Vision** (iOS/iPadOS) / **Google ML Kit** (Android) behind the same `redactReceipt(canvas)` interface.

---

## 3. Automated Price Tracking & Alert Pipeline

```mermaid
flowchart LR
    Cron["GitHub Actions Daily Cron"] --> AuthCheck["Verify X-Cron-Secret"]
    AuthCheck --> Query["Query active tracked items (<= 30 days, unclaimed)"]
    Query --> Group["Deduplicate by (channel, warehouse_id, item_number)"]
    Group --> Cap["Apply MAX_DAILY_APIFY_ITEMS Spend Cap"]
    Cap --> CheckWH["Warehouse items -> Apify vant47~costco-scraper"]
    Cap --> CheckWeb["Online items -> costco.com/p/-/<id> JSON-LD (free)"]
    CheckWH --> Fallback["Unmatched items -> mark stale, retry next cycle"]
    CheckWH --> SaveCache["Update priceCache + priceHistory"]
    CheckWeb --> SaveCache
    SaveCache --> Engine["Eligibility Engine (packages/core)"]
    Engine -->|"Drop detected & within 30d"| AlertDrop["Resend Email: Claim $X Drop"]
    Engine -->|"3 days before 30d or promo end"| AlertDue["Resend Email: Deadline Reminder"]
    AlertDrop --> LogAlert["Write alerts doc (deduped so no spam)"]
    AlertDue --> LogAlert
```

### Eligibility Engine Rules (`packages/core`)
- **Window:** `today <= purchaseDate + 30 days` (computed in the warehouse's/user's local timezone).
- **Sale-dated promos:** If `promoEnd` is present, effective claim deadline is `min(purchaseDate + 30 days, promoEnd)`.
- **Net price comparison:** Compares `netUnitPricePaid` (unit price minus linked instant-savings discount) against `currentSameChannelPrice` (never mixing warehouse vs. online).
- **Multi-quantity:** `potentialSavings = max(0, netUnitPricePaid - currentPrice) * qty`.
- **Alert deduplication:** Never re-email the same drop price twice; only alert again if the price drops *further* or when crossing the **3-day deadline reminder** threshold.
- **Stale/failed fetch rule:** A failed refresh updates `lastCheckStatus = "error"` and **never** overwrites the last known price or triggers a false alert.

---

## 4. Firestore Data Model

```mermaid
erDiagram
    USERS ||--o{ RECEIPTS : owns
    USERS ||--o{ TRACKED_ITEMS : tracks
    USERS ||--o{ ALERTS : receives
    PRICE_CACHE ||--o{ PRICE_HISTORY : records

    USERS {
        string uid PK
        string email
        string defaultWarehouseId
        string defaultZip
        bool emailAlertsEnabled
        string cohortStatus "invited | active | paused"
        timestamp createdAt
    }

    RECEIPTS {
        string receiptId PK
        string uid FK
        string channel "warehouse | online"
        string warehouseId "nullable for online"
        string purchaseDate "YYYY-MM-DD"
        string inputMode "camera | manual | paste"
        float subtotal
        float tax
        timestamp createdAt
    }

    TRACKED_ITEMS {
        string itemTrackId PK
        string receiptId FK
        string uid FK
        string channel "warehouse | online"
        string warehouseId
        string itemNumber
        string productUrlId "costco.com catalog id if known"
        string name
        int qty
        float unitPricePaid
        float instantSavingsPerUnit
        float netUnitPricePaid
        bool taxable
        string purchaseDate
        string eligibleUntil "purchaseDate + 30d"
        float latestPrice
        float potentialSavings
        string promoEnd "nullable"
        string status "tracking | drop_found | claimed | dismissed | expired"
        timestamp lastCheckedAt
    }

    PRICE_CACHE {
        string cacheKey PK "channel__warehouseId__itemNumber"
        string channel
        string warehouseId
        string itemNumber
        string productUrlId
        float currentPrice
        float regularPrice
        string promoText
        string promoStart
        string promoEnd
        string source "apify_vant47 | costco_jsonld"
        string lastCheckStatus "ok | not_found | error"
        timestamp lastCheckedAt
    }

    PRICE_HISTORY {
        string obsId PK
        float price
        string promoEnd
        string source
        timestamp observedAt
    }

    ALERTS {
        string alertId PK
        string uid FK
        string itemTrackId FK
        string type "price_drop | deadline_3d"
        float triggeredPrice
        float savingsAmount
        string deadlineDate
        timestamp sentAt
    }
```

### Firestore Security Rules Principles (`firestore.rules`)
- `users/{uid}`: owner read/write only (`request.auth.uid == uid`), with schema & field-size bounds.
- `receipts/{id}`, `trackedItems/{id}`, `alerts/{id}`: owner read/write only (`resource.data.uid == request.auth.uid`), preventing cross-user reads or uid hijacking on create.
- `priceCache/{key}` & `priceHistory/{id}`: **server-only writes** (via Firebase Admin SDK on Cloud Run); signed-in read-only if needed. No unauthenticated access.
- Rules will be audited independently with `firebase-rules-auditor` and must score **>= 4/5** before deploy.

---

## 5. REST API Contract (`/api/v1/*`)

All user endpoints require `Authorization: Bearer <Firebase ID Token>`.

| Method & Path | Purpose | Notes |
| --- | --- | --- |
| `GET /api/v1/health` | Uptime & version check | Public |
| `GET /api/v1/me` / `PATCH /api/v1/me` | Profile, default warehouse, alert prefs | Owner only |
| `POST /api/v1/receipts/parse` | Parse redacted JPEG or pasted text | In-memory only, rate-limited, returns draft items |
| `POST /api/v1/receipts` | Save confirmed receipt + start 30-day tracking | Runs strict allow-list + regex scrubber |
| `GET /api/v1/receipts` | List user's receipts | Owner only |
| `GET /api/v1/tracked-items` | List active, drop-found, claimed, expired items | Filterable by status/channel |
| `PATCH /api/v1/tracked-items/:id` | Edit item details, mark `claimed` / `dismissed` | Re-runs eligibility calc |
| `DELETE /api/v1/tracked-items/:id` | Delete item | Owner only |
| `GET /api/v1/alerts` | Alert history for user | Owner only |
| `POST /api/v1/jobs/check-prices` | Trigger daily price check & email alerts | Protected by `X-Cron-Secret` (timing-safe compare) |

---

## 6. Monorepo Layout (Cross-Platform Ready)

```text
costco_tracker/
├── package.json                  # npm workspaces
├── packages/
│   └── core/                     # Pure TypeScript (zero DOM / Node-only deps)
│       ├── src/eligibility.ts    # 30-day + promo-date math & savings calc
│       ├── src/schemas.ts        # Zod allow-lists for receipts, items, API DTOs
│       ├── src/pii.ts            # Shared PII regex patterns (redactor + server scrubber)
│       ├── src/types.ts          # Shared API & domain interfaces
│       └── tests/                # Unit tests for tax/discount/30-day edge cases
├── apps/
│   └── web/                      # Next.js App Router + Tailwind PWA (mobile-first)
│       ├── src/app/              # Screens: Home/Dashboard, Scan/Upload, Review, Item Detail, Settings
│       ├── src/app/api/v1/       # REST API routes (Firebase Admin SDK)
│       ├── src/lib/
│       │   ├── redaction/        # Tesseract.js WASM + barcode contrast mask (interface-based)
│       │   ├── extractors/       # ReceiptExtractor: gemini-ai-studio | openrouter-zdr
│       │   ├── pricing/          # PriceProvider: apify-vant47 | costco-jsonld
│       │   ├── notify/           # Notifier: resend
│       │   └── firebase/         # Client & Admin SDK init
│       └── public/               # PWA manifest + icons (iOS/Android installable)
├── scripts/
│   └── price_spike.py            # Day 1-2 feasibility spike (runs first)
├── .github/workflows/
│   ├── ci.yml                    # Typecheck, lint, unit tests on PR
│   └── daily-price-check.yml     # Scheduled cron calling /api/v1/jobs/check-prices
└── firestore.rules               # Audited Firestore security rules
```

### Future Native App Conversion Path (Zero Backend Rewrite)
| Platform | Path | Reused |
| --- | --- | --- |
| **iPhone / Android / iPad** | Wrap `apps/web` in **Capacitor** | 100% of `/api/v1/*`, `packages/core`, most React UI; swap camera & `Tesseract.js` for native Vision / ML Kit |
| **macOS / Windows** | Wrap `apps/web` in **Tauri** | 100% of `/api/v1/*`, `packages/core`, and React UI |

---

## 7. Security, Privacy & Spend Controls

- **Secrets:** Stored only in **Cloud Run env vars** and **GitHub Actions secrets** (`APIFY_API_TOKEN`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `RESEND_API_KEY`, `CRON_SECRET`). Never in client bundle, git, or logs.
- **Transport:** HTTPS/TLS 1.3 everywhere.
- **PII defense-in-depth:** Guided crop → on-device `Tesseract.js` + barcode auto-mask → 1-tap user review → canvas flatten/EXIF strip → in-memory server handling → strict Zod allow-list → regex scrubber → per-user Firestore isolation.
- **Abuse & cost controls (Reddit-ready):**
  - Invite/cohort flag (`cohortStatus`) for controlled rollout.
  - Per-user rate limit on `/api/v1/receipts/parse` (e.g., max 10 scans/day/user).
  - Hard `MAX_DAILY_APIFY_ITEMS` kill-switch on the cron job.
  - Deduplicated `(channel, warehouse_id, item_number)` cache ensures popular items are fetched once.
- **OpenRouter ZDR switch:** Single env var (`RECEIPT_EXTRACTOR=openrouter`) when you want zero-data-retention guarantees for public Reddit users.

---

## 8. Cost Scaling Estimate

| Scale | Active Unique `(warehouse, item#)` | Est. Apify Cost / mo | Hosting / DB / Auth | Email (Resend) | AI Parse (Gemini -> OpenRouter) | Total / mo |
| --- | --- | --- | --- | --- | --- | --- |
| **1–5 users (beta)** | ~30 items/day | **\$0** (~900 checks, inside \$5 free credit) | **\$0** (free tiers) | **\$0** (free tier) | **\$0** (free tier) | **\$0** |
| **100 Reddit users** | ~250–400 items/day* | ~\$35–\$60 (or **\$10–\$20** checking Mon/Thu + promo start) | **\$0–\$5** | **\$0** (needs ~\$10/yr domain) | **\$1–\$3** (ZDR) | **~\$12–\$25** (with smart schedule) |
| **500+ users** | Cache hits dominate (~600–1,000 items/day) | Move to batch/tiered scraper or direct promo-day schedule | **\$5–\$20** | **\$0–\$20** | **\$5–\$10** | **~\$30–\$80** |

*\*Assumes heavy item overlap across popular warehouses (Kirkland staples, electronics, Instant Savings items) and skipping checks on weekends unless promo start/end.*

> **Smart cost-saving lever:** Most Costco warehouse price drops align with **Instant Savings cycles** (monthly) and **Monday markdowns**. Checking 2–3x/week + checking every item on promo start dates cuts Apify cost by **~60%** while keeping ample time inside the 30-day window.

---

## 9. Open Gate Before Building App Code

Everything above hinges on **one validation step**: running `scripts/price_spike.py` against real receipt items to verify actual **warehouse price coverage, accuracy, promo dates, and cost per item** on `vant47~costco-scraper` (with `sunny_eternity/costco-scraper` and `costco.com/p/-/<id>` as fallbacks).
