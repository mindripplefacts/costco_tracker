export type Channel = 'warehouse' | 'online';

export type InputMode = 'camera' | 'manual' | 'paste';

export type CohortStatus = 'active' | 'invited' | 'paused';

export type TrackedItemStatus =
  | 'tracking'
  | 'drop_found'
  | 'claimed'
  | 'dismissed'
  | 'expired';

export type PriceSource = 'apify_vant47' | 'apify_sunny_eternity' | 'costco_jsonld';

export type PriceCheckStatus = 'ok' | 'not_found' | 'error';

export type AlertType = 'price_drop' | 'deadline_3d';

export interface UserProfile {
  uid: string;
  email: string | null;
  defaultWarehouseId: string | null;
  defaultZip: string | null;
  timeZone: string; // IANA timezone, e.g. America/New_York
  emailAlertsEnabled: boolean;
  cohortStatus: CohortStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ReceiptLineDraft {
  itemNumber: string;
  name: string;
  qty: number;
  unitPricePaid: number;
  instantSavingsPerUnit: number;
  taxable: boolean;
  confidence?: number;
}

export interface ParsedReceiptDraft {
  channel: Channel;
  warehouseId: string | null;
  zipCode: string | null;
  purchaseDate: string; // YYYY-MM-DD
  subtotal: number | null;
  tax: number | null;
  items: ReceiptLineDraft[];
  warnings: string[];
  extractor: 'gemini' | 'openrouter' | 'manual' | 'paste';
  scrubbedFields: number;
}

export interface ReceiptRecord {
  id: string;
  ownerId: string;
  channel: Channel;
  warehouseId: string | null;
  zipCode: string | null;
  timeZone: string;
  purchaseDate: string;
  inputMode: InputMode;
  subtotal: number | null;
  tax: number | null;
  itemCount: number;
  createdAt: string;
}

export interface TrackedItemRecord {
  id: string;
  receiptId: string;
  ownerId: string;
  channel: Channel;
  warehouseId: string | null;
  zipCode: string | null;
  timeZone: string;
  itemNumber: string;
  productUrlId: string | null;
  name: string;
  qty: number;
  unitPricePaid: number;
  instantSavingsPerUnit: number;
  netUnitPricePaid: number;
  taxable: boolean;
  purchaseDate: string;
  eligibleUntil: string;
  claimDeadline: string;
  latestPrice: number | null;
  latestRegularPrice: number | null;
  potentialSavings: number;
  promoText: string | null;
  promoStart: string | null;
  promoEnd: string | null;
  status: TrackedItemStatus;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PriceCacheRecord {
  cacheKey: string;
  channel: Channel;
  warehouseId: string | null;
  fetchedWarehouseId: string | null;
  itemNumber: string;
  productUrlId: string | null;
  title: string | null;
  currency: 'USD';
  currentPrice: number | null;
  regularPrice: number | null;
  promoText: string | null;
  promoStart: string | null;
  promoEnd: string | null;
  inStock: boolean | null;
  source: PriceSource;
  lastCheckStatus: PriceCheckStatus;
  lastCheckedAt: string;
}

export interface PriceHistoryRecord {
  id: string;
  cacheKey: string;
  price: number;
  regularPrice: number | null;
  promoStart: string | null;
  promoEnd: string | null;
  source: PriceSource;
  observedAt: string;
}

export type AlertEmailStatus = 'sent' | 'skipped_opt_out' | 'skipped_unconfigured' | 'failed';

export interface AlertRecord {
  id: string;
  dedupeKey: string;
  ownerId: string;
  receiptId: string;
  trackedItemId: string;
  type: AlertType;
  triggeredPrice: number;
  savingsAmount: number;
  deadlineDate: string;
  emailStatus?: AlertEmailStatus;
  sentAt: string;
}

export interface EligibilityResult {
  eligibleUntil: string; // purchaseDate + 30 days (YYYY-MM-DD)
  claimDeadline: string; // min(eligibleUntil, active promoEnd)
  daysLeft: number; // relative to asOfDate
  isExpired: boolean;
  isDropFound: boolean;
  isUrgent: boolean; // true only when active drop AND <= 3 days left
  netUnitPricePaid: number;
  unitDrop: number;
  potentialSavings: number;
  claimInstructions: string;
}
