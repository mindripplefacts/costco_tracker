import {
  MAX_LINE_LEN,
  isLikelyPiiLine,
  normalizeItemNumber,
  sanitizeItemNumber,
} from './pii.js';
import { addDaysIso, getTodayIso, isValidCalendarDate, roundMoney } from './eligibility.js';
import { sanitizeParsedDraft } from './schemas.js';
import type { Channel, ParsedReceiptDraft, ReceiptLineDraft } from './types.js';

export interface ParseHints {
  hintChannel?: Channel;
  hintWarehouseId?: string;
  hintPurchaseDate?: string;
}

const TOTAL_LINE_RE = /^\**\s*(?:TOTAL(?!\s+(?:NUMBER\s+OF|ITEMS\s+SOLD)\b)|AMOUNT\s+DUE)\b/i;
const FOOTER_STOP_RE =
  /^\**\s*(?:TOTAL|CHANGE|TEND|DEBIT\s+TEND|CREDIT\s+TEND|AMOUNT\s+DUE|TOTAL\s+NUMBER\s+OF\s+ITEMS|ITEMS\s+SOLD)\b/i;
const COUPON_REF_RE = /^(\d{4,10})\s*\/\s*(\d{4,10})\b/;
const LOCAL_TAX_FEE_RE =
  /^(?:CITY|COUNTY|STATE|LOCAL|LIQUOR|LIQUO|CRV|BOTTLE\s+DEPOSIT|BAG\s+FEE)\b.*?\s+\$?([\d,]+\.\d{2})/i;
const DATE_TOKEN_RE = /\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/;

function parseDateToken(mStr: string, dStr: string, yStr: string): string | null {
  const m = String(mStr).padStart(2, '0');
  const d = String(dStr).padStart(2, '0');
  const rawY = String(yStr);
  const y = rawY.length === 2 ? (Number(rawY) >= 70 ? `19${rawY}` : `20${rawY}`) : rawY;
  const candidate = `${y}-${m}-${d}`;
  return isValidCalendarDate(candidate) ? candidate : null;
}

function isReasonablePurchaseDate(isoDate: string, today: string): boolean {
  try {
    return isoDate >= addDaysIso(today, -365) && isoDate <= addDaysIso(today, 1);
  } catch {
    return false;
  }
}

function cleanItemName(raw: string): string {
  return raw
    .replace(/^\*+\s*/, '')
    .replace(/\s*\*+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function parseDiscountLine(line: string): { refSku: string | null; amount: number } | null {
  const trimmed = line.trim();
  const couponMatch = trimmed.match(COUPON_REF_RE);
  const hasTrailingMinus = /-\s*[ANYET*]?\s*$/i.test(trimmed);
  const hasLeadingMinusAmt = /(?:^|\s)-\$?[\d,]+\.\d{2}(?:\s*[ANYET*]?\s*$)/i.test(trimmed);

  // Treat "0000278608 /1562701   3.00-A" (and OCR-dropped minus) strictly as a coupon line
  if (!couponMatch && !hasTrailingMinus && !hasLeadingMinusAmt) return null;

  const amtMatch = trimmed.match(/([\d,]+\.\d{2})-?\s*[ANYET*]?\s*$/i);
  if (!amtMatch) return null;
  const amount = Number(amtMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const refSku = couponMatch ? normalizeItemNumber(couponMatch[2]) : null;
  return { refSku, amount };
}

/**
 * Merges duplicate identical lines (same itemNumber, unitPricePaid, instantSavingsPerUnit, taxable)
 * into a single entry with combined qty so daily checks and alerts aren't doubled.
 */
function mergeDuplicateItems(items: ReceiptLineDraft[]): ReceiptLineDraft[] {
  const merged: ReceiptLineDraft[] = [];
  const indexByKey = new Map<string, number>();

  for (const it of items) {
    const key = `${it.itemNumber}|${it.unitPricePaid.toFixed(2)}|${it.instantSavingsPerUnit.toFixed(2)}|${it.taxable ? 1 : 0}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const target = merged[existingIdx];
      if (target.qty + it.qty <= 99) {
        target.qty += it.qty;
        continue;
      }
    }
    indexByKey.set(key, merged.length);
    merged.push({ ...it });
  }
  return merged;
}

/**
 * Deterministic linear-time parser for pasted/copied or on-device OCR Costco receipt text.
 * Runs identically in browser (signed-out preview) and server.
 */
export function parsePastedReceiptText(rawText: string, hints: ParseHints = {}): ParsedReceiptDraft {
  const today = getTodayIso();
  const safeRaw = String(rawText || '').slice(0, 40_000);
  const lines = safeRaw
    .split(/\r?\n/)
    .slice(0, 500)
    .map((l) => l.trim().slice(0, MAX_LINE_LEN))
    .filter(Boolean);

  let warehouseId: string | null = hints.hintWarehouseId || null;
  let purchaseDate: string | null = hints.hintPurchaseDate || null;
  const detectedChannel: Channel = /costco\.com|order\s*#|shipping/i.test(safeRaw) ? 'online' : 'warehouse';
  const channel: Channel = hints.hintChannel || detectedChannel;
  let subtotal: number | null = null;
  let tax: number | null = null;
  let localFeesTotal = 0;
  let seenMemberLine = false;
  let inFooter = false;
  const rawItems: ReceiptLineDraft[] = [];
  const warnings: string[] = [];
  let scrubbedPiiLines = 0;
  let pendingQty: { qty: number; unitPrice: number } | null = null;

  for (const line of lines) {
    // Check PII BEFORE date extraction so "Date of Birth = xx/xx/xx KEYED" never hijacks purchaseDate
    const lineIsPii = isLikelyPiiLine(line);
    if (/\b(?:MEMBER|MBR)\b/i.test(line)) {
      seenMemberLine = true;
    }

    // Extract warehouse # from header lines (with or without WHSE/WAREHOUSE keyword)
    if (!inFooter && !warehouseId) {
      const whKwMatch = line.match(/\b(?:WHSE|WAREHOUSE)\s*#?\s*(\d{2,5})\b/i);
      if (whKwMatch) {
        warehouseId = whKwMatch[1];
        continue;
      }
      if (!seenMemberLine && rawItems.length === 0 && !lineIsPii) {
        const hashWhMatch = line.match(/#(\d{2,5})\b/);
        if (hashWhMatch) {
          warehouseId = hashWhMatch[1];
        }
      }
    }

    // Detect purchase date from non-PII lines (including below TOTAL, where Costco often prints it)
    if (!purchaseDate && !lineIsPii) {
      const dm = line.match(DATE_TOKEN_RE);
      if (dm) {
        const parsed = parseDateToken(dm[1], dm[2], dm[3]);
        if (parsed && isReasonablePurchaseDate(parsed, today)) {
          purchaseDate = parsed;
        }
      }
    }

    if (TOTAL_LINE_RE.test(line) || FOOTER_STOP_RE.test(line)) {
      inFooter = true;
      pendingQty = null;
      continue;
    }

    if (inFooter) {
      if (lineIsPii) scrubbedPiiLines += 1;
      continue;
    }

    const subMatch = line.match(/^SUB[\s-]?TOTAL\s+\$?([\d,]+\.\d{2})/i);
    if (subMatch) {
      subtotal = Number(subMatch[1].replace(/,/g, ''));
      continue;
    }
    const taxMatch = line.match(/^(?:SALES\s+|TOTAL\s+)?TAX(?:\s+\d)?\s+\$?([\d,]+\.\d{2})/i);
    if (taxMatch) {
      tax = Number(taxMatch[1].replace(/,/g, ''));
      continue;
    }

    const qtyOnlyMatch = line.match(/^(\d{1,2})\s*@\s*\$?([\d,]+\.\d{2})$/);
    if (qtyOnlyMatch) {
      pendingQty = {
        qty: Math.max(1, parseInt(qtyOnlyMatch[1], 10)),
        unitPrice: Number(qtyOnlyMatch[2].replace(/,/g, '')),
      };
      continue;
    }

    const discount = parseDiscountLine(line);
    if (discount) {
      if (rawItems.length > 0 && (discount.refSku || /^\$?[\d,]+\.\d{2}-|^-/.test(line))) {
        const target = discount.refSku
          ? [...rawItems].reverse().find((it) => it.itemNumber === discount.refSku)
          : rawItems[rawItems.length - 1];
        if (target) {
          target.instantSavingsPerUnit = Math.min(
            target.unitPricePaid,
            roundMoney(target.instantSavingsPerUnit + discount.amount / Math.max(1, target.qty))
          );
          continue;
        }
      }
      warnings.push('Skipped an unmatched negative/refund line — verify totals manually.');
      continue;
    }

    if (lineIsPii) {
      scrubbedPiiLines += 1;
      continue;
    }

    // Track local liquor/CRV/bottle fees separately so subtotal check avoids false mismatch warnings
    const feeMatch = line.match(LOCAL_TAX_FEE_RE);
    if (feeMatch) {
      const fee = Number(feeMatch[1].replace(/,/g, ''));
      if (Number.isFinite(fee) && fee >= 0) localFeesTotal = roundMoney(localFeesTotal + fee);
      continue;
    }

    if (line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim());
      if (parts.length >= 3) {
        const sku = sanitizeItemNumber(parts[0]);
        const price = Number(parts[2].replace(/[$,]/g, ''));
        const rawSav = parts[3] ? parts[3].replace(/[$,\s]/g, '').replace(/-$/, '').replace(/^-/, '') : '0';
        const savings = Number(rawSav) || 0;
        const qty = parts[4] ? Math.max(1, parseInt(parts[4], 10) || 1) : 1;
        const taxable = parts[5] ? /^(true|yes|1|a|t|y)$/i.test(parts[5]) : false;
        if (sku.length >= 4 && sku.length <= 10 && Number.isFinite(price) && price > 0) {
          rawItems.push({
            itemNumber: normalizeItemNumber(sku),
            name: cleanItemName(parts[1]),
            qty,
            unitPricePaid: price,
            instantSavingsPerUnit: Math.min(Math.max(0, savings), price),
            taxable,
            confidence: 0.98,
          });
          pendingQty = null;
          continue;
        }
      }
    }

    const itemMatch = line.match(
      /^(?:[E*]\s*){0,2}(\d{4,10})\s+(.+?)\s+\$?([\d,]+\.\d{2})(?:\s+([ANYET])\*?)?$/i
    );
    if (itemMatch) {
      const sku = sanitizeItemNumber(itemMatch[1]);
      const name = cleanItemName(itemMatch[2]);
      const lineTotal = Number(itemMatch[3].replace(/,/g, ''));
      const taxFlag = (itemMatch[4] || '').toUpperCase();
      // Skip bare coupon-ref-looking lines whose trailing "-" got dropped by OCR
      if (name.startsWith('/')) continue;
      if (sku.length >= 4 && sku.length <= 10 && name && Number.isFinite(lineTotal) && lineTotal > 0) {
        let qty = 1;
        let unitPricePaid = lineTotal;
        if (pendingQty && Math.abs(pendingQty.qty * pendingQty.unitPrice - lineTotal) < 0.05) {
          qty = pendingQty.qty;
          unitPricePaid = pendingQty.unitPrice;
        }
        rawItems.push({
          itemNumber: normalizeItemNumber(sku),
          name,
          qty,
          unitPricePaid,
          instantSavingsPerUnit: 0,
          taxable: taxFlag === 'A' || taxFlag === 'T' || taxFlag === 'Y',
          confidence: 0.9,
        });
        pendingQty = null;
      }
    }
  }

  const items = mergeDuplicateItems(rawItems);

  if (items.length === 0) {
    warnings.push('No valid item lines matched. Try format: 6262016  KS BATH TISSUE  20.99');
  }

  if (subtotal !== null && items.length > 0) {
    const computed = roundMoney(
      items.reduce((s, it) => s + (it.unitPricePaid - it.instantSavingsPerUnit) * it.qty, 0)
    );
    const diff = Math.abs(roundMoney(computed + localFeesTotal) - subtotal);
    if (diff > 0.05) {
      warnings.push(
        `Items net $${computed.toFixed(2)} vs. receipt subtotal $${subtotal.toFixed(2)} — check for missing items or local fees.`
      );
    }
  }

  const draft = sanitizeParsedDraft(
    {
      channel,
      warehouseId,
      purchaseDate: purchaseDate || today,
      subtotal,
      tax,
      items,
      warnings,
    },
    'paste',
    today
  );
  draft.scrubbedFields += scrubbedPiiLines;
  return draft;
}

/**
 * Normalizes common Tesseract artifacts on tilted thermal Costco receipts before feeding
 * into the shared deterministic parser (strips border glyphs, tildes, trailing colons/pipes,
 * stray leading 1–2 char noise before 5–7 digit SKUs, and OCR tax-letter noise like "En"/"£").
 */
export function normalizeOcrLineForParsing(line: string): string {
  let s = String(line || '')
    .slice(0, MAX_LINE_LEN)
    .replace(/[|~`^«»“”"'—–]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip stray trailing punctuation/pipes/single-char border artifacts after a price
  s = s.replace(/\s*[:;.,|\\/[\]{}()]+$/g, '').trim();

  // Collapse leading border/thumb noise before a 5–7 digit item number (e.g. "» 4 E 1072687 ...")
  s = s.replace(/^[^0-9A-Za-z]*(?:[A-Za-z0-9]{1,2}\s+){0,3}(?=[E*]?\s*\d{5,7}\s+[A-Za-z]{2})/i, '');

  // Collapse trailing OCR artifacts after tax flag (e.g. "14.43 En" -> "14.43 E", "18.49 £" -> "18.49 E")
  s = s.replace(/(\d+\.\d{2})\s+[£€]$/i, '$1 E');
  s = s.replace(/(\d+\.\d{2})\s+([AE])\s*[a-z0-9:;.,|]{0,2}$/i, '$1 $2');

  // Repair OCR'd Costco discount lines like "3.03-A" or "3.00-R" -> preserve trailing "-"
  s = s.replace(/(\d+\.\d{2})-([ARET])?$/i, (_, amt, flag) => `${amt}-${flag && /[AE]/i.test(flag) ? flag.toUpperCase() : 'A'}`);

  // Strip stray leading symbol before SUBTOTAL / TAX / TOTAL / **** TOTAL
  s = s.replace(/^[^A-Za-z*]+(?=(?:SUB[\s-]?TOTAL|TAX|\*+\s*TOTAL|TOTAL)\b)/i, '');

  return s.trim();
}

export function parseOcrReceiptText(rawText: string, hints: ParseHints = {}): ParsedReceiptDraft {
  const normalized = String(rawText || '')
    .slice(0, 40_000)
    .split(/\r?\n/)
    .slice(0, 500)
    .map(normalizeOcrLineForParsing)
    .filter(Boolean)
    .join('\n');
  return parsePastedReceiptText(normalized, hints);
}
