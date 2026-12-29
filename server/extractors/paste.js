import {
  MAX_LINE_LEN,
  getTodayIso,
  isLikelyPiiLine,
  isValidCalendarDate,
  normalizeItemNumber,
  roundMoney,
  sanitizeItemNumber,
  sanitizeParsedDraft,
} from '../../packages/core/dist/index.js';

function parseDateToken(mStr, dStr, yStr) {
  const m = String(mStr).padStart(2, '0');
  const d = String(dStr).padStart(2, '0');
  const y = String(yStr).length === 2 ? `20${yStr}` : String(yStr);
  const candidate = `${y}-${m}-${d}`;
  return isValidCalendarDate(candidate) ? candidate : null;
}

function parseDiscountLine(line) {
  const trimmed = line.trim();
  const hasSlash = trimmed.includes('/');
  const hasTrailingMinus = /-\s*[ANYET*]?\s*$/i.test(trimmed);
  const hasLeadingMinusAmt = /(?:^|\s)-\$?[\d,]+\.\d{2}(?:\s*[ANYET*]?\s*$)/i.test(trimmed);
  if (!hasTrailingMinus && !hasLeadingMinusAmt) return null;

  const amtMatch = trimmed.match(/([\d,]+\.\d{2})-?\s*[ANYET*]?\s*$/i);
  if (!amtMatch) return null;
  const amount = Number(amtMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  let refSku = null;
  if (hasSlash) {
    const slashIdx = trimmed.indexOf('/');
    const afterSlash = trimmed.slice(slashIdx + 1).trim();
    const skuMatch = afterSlash.match(/^(\d{4,10})\b/);
    if (skuMatch) {
      refSku = normalizeItemNumber(skuMatch[1]);
    }
  }
  return { refSku, amount };
}

/**
 * Deterministic linear-time parser for pasted/copied Costco receipt text.
 */
export function parsePastedReceiptText(rawText, hints = {}) {
  const today = getTodayIso();
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim().slice(0, MAX_LINE_LEN))
    .filter(Boolean);

  let warehouseId = hints.hintWarehouseId || null;
  let purchaseDate = hints.hintPurchaseDate || null;
  const detectedChannel = /costco\.com|order\s*#|shipping/i.test(rawText) ? 'online' : 'warehouse';
  const channel = hints.hintChannel || detectedChannel;
  let subtotal = null;
  let tax = null;
  const items = [];
  const warnings = [];
  let scrubbedPiiLines = 0;
  let pendingQty = null;

  for (const line of lines) {
    const whMatch = line.match(/\b(?:WHSE|WAREHOUSE)\s*#?\s*(\d{2,5})\b/i);
    if (whMatch && !warehouseId) {
      warehouseId = whMatch[1];
      continue;
    }

    if (!purchaseDate) {
      const dm = line.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
      if (dm) {
        const parsed = parseDateToken(dm[1], dm[2], dm[3]);
        if (parsed) purchaseDate = parsed;
      }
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
    if (/^(TOTAL|CHANGE|TEND|DEBIT\s+TEND|CREDIT\s+TEND|AMOUNT|TOTAL\s+NUMBER\s+OF\s+ITEMS)\b/i.test(line)) {
      pendingQty = null;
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
      if (items.length > 0 && (discount.refSku || /^\$?[\d,]+\.\d{2}-|^-/.test(line))) {
        const target = discount.refSku
          ? [...items].reverse().find((it) => it.itemNumber === discount.refSku)
          : items[items.length - 1];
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

    if (isLikelyPiiLine(line)) {
      scrubbedPiiLines += 1;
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
          items.push({
            itemNumber: normalizeItemNumber(sku),
            name: parts[1],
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
      const name = itemMatch[2].trim();
      const lineTotal = Number(itemMatch[3].replace(/,/g, ''));
      const taxFlag = (itemMatch[4] || '').toUpperCase();
      if (sku.length >= 4 && sku.length <= 10 && Number.isFinite(lineTotal) && lineTotal > 0) {
        let qty = 1;
        let unitPricePaid = lineTotal;
        if (pendingQty && Math.abs(pendingQty.qty * pendingQty.unitPrice - lineTotal) < 0.05) {
          qty = pendingQty.qty;
          unitPricePaid = pendingQty.unitPrice;
        }
        items.push({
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

  if (items.length === 0) {
    warnings.push('No valid item lines matched. Try format: 6262016  KS BATH TISSUE  20.99');
  }

  if (subtotal !== null && items.length > 0) {
    const computed = roundMoney(
      items.reduce((s, it) => s + (it.unitPricePaid - it.instantSavingsPerUnit) * it.qty, 0)
    );
    if (Math.abs(computed - subtotal) > 0.05) {
      warnings.push(
        `Items net $${computed.toFixed(2)} vs. receipt subtotal $${subtotal.toFixed(2)} — please double-check missing or weighted lines.`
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
