import { z } from 'zod';
import { isValidItemNumber, normalizeItemNumber, sanitizeItemNumber, scrubPiiText } from './pii.js';
import { getTodayIso, isValidCalendarDate } from './eligibility.js';
import type { ParsedReceiptDraft, ReceiptLineDraft } from './types.js';

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const ChannelSchema = z.enum(['warehouse', 'online']);
export const InputModeSchema = z.enum(['camera', 'manual', 'paste']);
export const TrackedItemStatusSchema = z.enum([
  'tracking',
  'drop_found',
  'claimed',
  'dismissed',
  'expired',
]);

// Client-settable status values (prevents clients from forging 'drop_found' or resurrecting 'expired')
export const ClientItemStatusSchema = z.enum(['claimed', 'dismissed', 'tracking']);

const ValidCalendarDateSchema = z
  .string()
  .trim()
  .regex(ISO_DATE_RE, 'Date must be YYYY-MM-DD')
  .refine(isValidCalendarDate, 'Date is not a valid calendar date');

const ValidPurchaseDateSchema = ValidCalendarDateSchema.refine((d) => {
  const today = getTodayIso();
  // Allow up to +1 day for timezone travel and up to 365 days back for manual history
  return d <= addOneDay(today) && d >= subtractDays(today, 365);
}, 'Purchase date must be within the last 365 days');

function addOneDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return dt.toISOString().slice(0, 10);
}

function subtractDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - days));
  return dt.toISOString().slice(0, 10);
}

export const ReceiptLineInputSchema = z
  .object({
    itemNumber: z
      .string()
      .trim()
      .transform(sanitizeItemNumber)
      .refine(isValidItemNumber, 'Item number must be 4–10 digits')
      .transform(normalizeItemNumber),
    name: z
      .string()
      .trim()
      .min(1, 'Item name is required')
      .max(120, 'Item name must be 120 characters or less'),
    qty: z.number().int().min(1).max(99).default(1),
    unitPricePaid: z.number().finite().positive().max(25000),
    instantSavingsPerUnit: z.number().finite().min(0).max(25000).default(0),
    taxable: z.boolean().default(false),
    confidence: z.number().min(0).max(1).optional(),
  })
  .strict()
  .refine(
    (it) => it.instantSavingsPerUnit <= it.unitPricePaid,
    'Instant savings cannot exceed item unit price'
  );

export const SaveReceiptRequestSchema = z
  .object({
    channel: ChannelSchema,
    warehouseId: z
      .string()
      .trim()
      .regex(/^\d{1,6}$/, 'Warehouse ID must be numeric')
      .nullable()
      .optional()
      .default(null),
    zipCode: z
      .string()
      .trim()
      .regex(/^\d{5}$/, 'ZIP code must be 5 digits')
      .nullable()
      .optional()
      .default(null),
    purchaseDate: ValidPurchaseDateSchema,
    inputMode: InputModeSchema,
    subtotal: z.number().finite().min(0).max(100000).nullable().optional().default(null),
    tax: z.number().finite().min(0).max(25000).nullable().optional().default(null),
    idempotencyKey: z.string().trim().regex(/^[A-Za-z0-9_-]{8,80}$/).optional(),
    items: z.array(ReceiptLineInputSchema).min(1, 'Add at least one item').max(80),
  })
  .strict()
  .refine(
    (val) => val.channel === 'online' || Boolean(val.warehouseId),
    'Warehouse number is required for in-warehouse receipts'
  );

export const ParseReceiptRequestSchema = z
  .object({
    imageDataUrl: z
      .string()
      .regex(
        /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
        'Invalid image data URL'
      )
      .max(6_000_000, 'Image exceeds 4.5 MB limit after compression')
      .optional(),
    pastedText: z.string().trim().min(1).max(20_000).optional(),
    hintChannel: ChannelSchema.optional(),
    hintWarehouseId: z.string().trim().regex(/^\d{1,6}$/).optional(),
    hintPurchaseDate: ValidCalendarDateSchema.optional(),
  })
  .strict()
  .refine(
    (val) => Boolean(val.imageDataUrl) !== Boolean(val.pastedText),
    'Provide either a cropped receipt image or pasted receipt text (not both)'
  );

export const UpdateTrackedItemSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    qty: z.number().int().min(1).max(99).optional(),
    unitPricePaid: z.number().finite().positive().max(25000).optional(),
    instantSavingsPerUnit: z.number().finite().min(0).max(25000).optional(),
    taxable: z.boolean().optional(),
    status: ClientItemStatusSchema.optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, 'Provide at least one field to update');

export const UpdateProfileSchema = z
  .object({
    defaultWarehouseId: z.string().trim().regex(/^\d{1,6}$/).nullable().optional(),
    defaultZip: z.string().trim().regex(/^\d{5}$/).nullable().optional(),
    emailAlertsEnabled: z.boolean().optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, 'Provide at least one field to update');

/**
 * Strict allow-list sanitizer applied to every Vision AI or pasted-text output.
 * Drops every unrecognized field and scrubs PII *before* truncating strings.
 */
export function sanitizeParsedDraft(
  raw: unknown,
  extractor: ParsedReceiptDraft['extractor'],
  fallbackDate: string
): ParsedReceiptDraft {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  let scrubbedFields = 0;

  const channel = obj.channel === 'online' ? 'online' : 'warehouse';
  const rawWh =
    typeof obj.warehouseId === 'string' || typeof obj.warehouseId === 'number'
      ? String(obj.warehouseId).replace(/\D/g, '').slice(0, 6)
      : '';
  const warehouseId = channel === 'online' ? null : rawWh.length >= 1 ? rawWh : null;

  const rawZip =
    typeof obj.zipCode === 'string' || typeof obj.zipCode === 'number'
      ? String(obj.zipCode).replace(/\D/g, '').slice(0, 5)
      : '';
  const zipCode = channel === 'online' ? null : /^\d{5}$/.test(rawZip) ? rawZip : null;

  const rawDate = typeof obj.purchaseDate === 'string' ? obj.purchaseDate.trim() : '';
  const purchaseDate = isValidCalendarDate(rawDate) ? rawDate : fallbackDate;

  const numOrNull = (v: unknown): number | null => {
    const n =
      typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/[$,\s]/g, '')) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.round((n + 1e-9) * 100) / 100 : null;
  };

  const warnings: string[] = [];
  if (Array.isArray(obj.warnings)) {
    for (const w of obj.warnings.slice(0, 10)) {
      if (typeof w === 'string' && w.trim()) {
        const res = scrubPiiText(w);
        scrubbedFields += res.redactedCount;
        if (res.text) warnings.push(res.text.slice(0, 180));
      }
    }
  }

  const rawItems = Array.isArray(obj.items) ? obj.items.slice(0, 80) : [];
  const items: ReceiptLineDraft[] = [];

  for (const entry of rawItems) {
    if (typeof entry !== 'object' || entry === null) continue;
    const it = entry as Record<string, unknown>;
    const rawSku = sanitizeItemNumber(String(it.itemNumber ?? ''));
    const rawName = typeof it.name === 'string' ? it.name : '';
    // Scrub BEFORE slicing so a long digit run isn't truncated below detection length
    const scrubbedName = scrubPiiText(rawName);
    scrubbedFields += scrubbedName.redactedCount;
    const cleanName = scrubbedName.text.slice(0, 120);

    if (!isValidItemNumber(rawSku)) {
      if (rawSku.length > 10) {
        scrubbedFields += 1;
        warnings.push('Skipped a line with an 11+ digit number (possible membership/card number).');
      } else if (cleanName) {
        warnings.push(`Skipped line "${cleanName}" (missing valid 4–10 digit item number)`);
      }
      continue;
    }

    const itemNumber = normalizeItemNumber(rawSku);
    const unitPriceRaw = numOrNull(it.unitPricePaid ?? it.price);
    if (unitPriceRaw === null || unitPriceRaw <= 0) {
      warnings.push(`Item #${itemNumber} needs a price paid`);
      continue;
    }

    const qtyRaw = typeof it.qty === 'number' ? Math.round(it.qty) : Number(it.qty);
    const qty = Number.isFinite(qtyRaw) && qtyRaw >= 1 && qtyRaw <= 99 ? Math.round(qtyRaw) : 1;

    const savingsRaw = numOrNull(it.instantSavingsPerUnit ?? it.discount ?? 0) ?? 0;
    const instantSavingsPerUnit = Math.min(savingsRaw, unitPriceRaw);
    if (savingsRaw > unitPriceRaw) {
      warnings.push(`Capped instant savings on item #${itemNumber} to price paid ($${unitPriceRaw.toFixed(2)}).`);
    }

    const confidence =
      typeof it.confidence === 'number' && it.confidence >= 0 && it.confidence <= 1
        ? it.confidence
        : undefined;

    items.push({
      itemNumber,
      name: cleanName || `Item #${itemNumber}`,
      qty,
      unitPricePaid: unitPriceRaw,
      instantSavingsPerUnit,
      taxable: Boolean(it.taxable),
      ...(confidence !== undefined ? { confidence } : {}),
    });
  }

  if (channel === 'warehouse' && !warehouseId) {
    warnings.push('Enter your Costco warehouse number (e.g., 1206).');
  }

  return {
    channel,
    warehouseId,
    zipCode,
    purchaseDate,
    subtotal: numOrNull(obj.subtotal),
    tax: numOrNull(obj.tax),
    items,
    warnings,
    extractor,
    scrubbedFields,
  };
}
