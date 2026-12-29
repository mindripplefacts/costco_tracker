export type Channel = 'warehouse' | 'online';

export type InputMode = 'camera' | 'manual' | 'paste';

export type TrackedItemStatus =
  | 'tracking'
  | 'drop_found'
  | 'claimed'
  | 'dismissed'
  | 'expired';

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
  itemNumber: string;
  name: string;
  qty: number;
  unitPricePaid: number;
  instantSavingsPerUnit: number;
  netUnitPricePaid: number;
  taxable: boolean;
  purchaseDate: string;
  eligibleUntil: string;
  latestPrice: number | null;
  latestRegularPrice: number | null;
  potentialSavings: number;
  promoText: string | null;
  promoStart: string | null;
  promoEnd: string | null;
  claimDeadline: string;
  status: TrackedItemStatus;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PriceCacheRecord {
  cacheKey: string;
  channel: Channel;
  warehouseId: string | null;
  itemNumber: string;
  title: string | null;
  currentPrice: number | null;
  regularPrice: number | null;
  promoText: string | null;
  promoStart: string | null;
  promoEnd: string | null;
  inStock: boolean | null;
  source: 'apify_vant47' | 'costco_jsonld';
  lastCheckStatus: 'ok' | 'not_found' | 'error';
  lastCheckedAt: string;
}

export interface EligibilityResult {
  eligibleUntil: string; // purchaseDate + 30 days (YYYY-MM-DD)
  claimDeadline: string; // min(eligibleUntil, promoEnd) when promo active
  daysLeft: number; // relative to asOfDate (can be negative if expired)
  isExpired: boolean;
  isDropFound: boolean;
  isUrgent: boolean; // <= 3 days left on an active drop or deadline
  netUnitPricePaid: number;
  unitDrop: number;
  potentialSavings: number;
  claimInstructions: string;
}
