/**
 * Swappable ReceiptExtractor adapters:
 *   - gemini: Gemini API (use a paid/no-training key for real user photos; GEMINI_API_KEY)
 *   - openrouter: OpenRouter ZDR endpoint (OPENROUTER_API_KEY, data_collection: deny + zdr: true)
 *   - paste: Deterministic local parser for copied/typed receipt text (zero external API)
 *
 * Security: Never logs raw images, raw AI text, upstream error bodies, or API keys.
 */

import {
  getTodayIso,
  isLikelyPiiLine,
  isValidCalendarDate,
  normalizeItemNumber,
  sanitizeItemNumber,
  sanitizeParsedDraft,
} from '../packages/core/dist/index.js';

const MAX_LINE_LEN = 240;
const AI_TIMEOUT_MS = 25_000;

const EXTRACTION_SYSTEM_PROMPT = `You extract purchased line items from a Costco warehouse receipt OR Costco.com online order.
PRIVACY RULES — STRICT:
- NEVER extract, repeat, or include membership numbers, credit/debit card numbers, last 4 digits, auth/approval/AID/TVR/IAD/TSI/SEQ/REF codes, barcodes, cashier/operator names, phone numbers, or email addresses.

EXTRACTION RULES:
- Return ONLY valid JSON matching this exact shape (no markdown fences):
{
  "channel": "warehouse" | "online",
  "warehouseId": "1206" | null,
  "zipCode": "27523" | null,
  "purchaseDate": "YYYY-MM-DD",
  "subtotal": number | null,
  "tax": number | null,
  "items": [
    {
      "itemNumber": "digits only (4-10 digits)",
      "name": "short clean product name",
      "qty": integer >= 1,
      "unitPricePaid": number (BEFORE instant savings discount),
      "instantSavingsPerUnit": number (>= 0, positive value of any matching discount line),
      "taxable": boolean,
      "confidence": number between 0 and 1
    }
  ],
  "warnings": ["short warning string if anything was blurry or ambiguous"]
}
- Costco instant-savings discount lines appear below an item with a trailing minus (e.g., "0000371234 /1922924  8.00-" or "4.00-"). Attach that discount to the matching item's instantSavingsPerUnit (per unit, positive) — do NOT emit discount lines as separate items.
- For Costco 2-line quantity syntax ("2 @ 12.99" above or below "6262016 ITEM 25.98 A"), set qty=2 and unitPricePaid=12.99.
- Ignore returns/refunds (negative item prices), SUBTOTAL, TAX, TOTAL, CHANGE, TEND, and payment lines.`;

export class ExtractorError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = 'ExtractorError';
    this.statusCode = statusCode;
  }
}

function stripJsonFences(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) return fenced[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start !== -1 && end > start) return s.slice(start, end + 1);
  return s;
}

function parseDateToken(mStr, dStr, yStr) {
  const m = String(mStr).padStart(2, '0');
  const d = String(dStr).padStart(2, '0');
  const y = String(yStr).length === 2 ? `20${yStr}` : String(yStr);
  const candidate = `${y}-${m}-${d}`;
  return isValidCalendarDate(candidate) ? candidate : null;
}

/**
 * Linear-time check for Costco instant-savings lines (no catastrophic backtracking):
 *   "0000371234 /1922924   8.00-"
 *   "0000371234 / 1922924 -8.00"
 *   "/1922924 8.00- N"
 *   "4.00-"
 */
function parseDiscountLine(line) {
  const trimmed = line.trim();
  // Require an explicit minus sign OR coupon/sku slash with leading minus/trailing minus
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
  let pendingQty = null; // Handles Costco 2-line "2 @ 12.99" format

  for (const line of lines) {
    // Detect warehouse number
    const whMatch = line.match(/\b(?:WHSE|WAREHOUSE)\s*#?\s*(\d{2,5})\b/i);
    if (whMatch && !warehouseId) {
      warehouseId = whMatch[1];
      continue;
    }

    // Keep the FIRST valid receipt date (avoids promo/return dates overwriting purchase date)
    if (!purchaseDate) {
      const dm = line.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
      if (dm) {
        const parsed = parseDateToken(dm[1], dm[2], dm[3]);
        if (parsed) purchaseDate = parsed;
      }
    }

    // Subtotal / tax / footer skip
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

    // Costco 2-line qty format: "2 @ 12.99"
    const qtyOnlyMatch = line.match(/^(\d{1,2})\s*@\s*\$?([\d,]+\.\d{2})$/);
    if (qtyOnlyMatch) {
      pendingQty = {
        qty: Math.max(1, parseInt(qtyOnlyMatch[1], 10)),
        unitPrice: Number(qtyOnlyMatch[2].replace(/,/g, '')),
      };
      continue;
    }

    // Instant savings discount line (requires explicit minus sign so slash-in-product-name never misfires)
    const discount = parseDiscountLine(line);
    if (discount) {
      // Only attach when there's a matching coupon reference or a parent item right above
      if (items.length > 0 && (discount.refSku || /^\$?[\d,]+\.\d{2}-|^-/.test(line))) {
        const target = discount.refSku
          ? [...items].reverse().find((it) => it.itemNumber === discount.refSku)
          : items[items.length - 1];
        if (target) {
          target.instantSavingsPerUnit = Math.min(
            target.unitPricePaid,
            Math.round((target.instantSavingsPerUnit + discount.amount / Math.max(1, target.qty)) * 100) / 100
          );
          continue;
        }
      }
      // Unmatched negative line (return/refund) — skip safely with warning
      warnings.push('Skipped an unmatched negative/refund line — verify totals manually.');
      continue;
    }

    // Drop PII lines before any item extraction
    if (isLikelyPiiLine(line)) {
      scrubbedPiiLines += 1;
      continue;
    }

    // Pipe-delimited format: itemNumber | name | price | savings(opt) | qty(opt) | taxable(opt)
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

    // Standard Costco thermal line: [E|*] 6262016 KS BATH TISSUE 30CT 20.99 [A|N|Y|E|T][*]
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
    const computed = Math.round(
      items.reduce((s, it) => s + (it.unitPricePaid - it.instantSavingsPerUnit) * it.qty, 0) * 100
    ) / 100;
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

function buildSafeHints(hints = {}) {
  const safe = {};
  if (hints.hintChannel === 'warehouse' || hints.hintChannel === 'online') {
    safe.channel = hints.hintChannel;
  }
  if (typeof hints.hintWarehouseId === 'string' && /^\d{1,6}$/.test(hints.hintWarehouseId)) {
    safe.warehouseId = hints.hintWarehouseId;
  }
  if (typeof hints.hintPurchaseDate === 'string' && isValidCalendarDate(hints.hintPurchaseDate)) {
    safe.purchaseDate = hints.hintPurchaseDate;
  }
  return safe;
}

function safeJsonParse(rawText) {
  try {
    return JSON.parse(stripJsonFences(rawText));
  } catch {
    throw new ExtractorError('Could not read items from the photo. Please retake clearly or use Paste/Type mode.', 502);
  }
}

async function extractWithGemini(imageDataUrl, hints) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new ExtractorError(
      'Photo scanner is not configured yet. Please use Paste receipt text or Type manually.',
      503
    );
  }
  const match = imageDataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw new ExtractorError('Invalid image format.', 400);
  }
  const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const base64Data = match[2];
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const safeHints = buildSafeHints(hints);

  const hintText = Object.entries(safeHints)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: EXTRACTION_SYSTEM_PROMPT }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: `Extract the items and return only JSON.\n${hintText}` },
              { inlineData: { mimeType, data: base64Data } },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 4096,
          responseMimeType: 'application/json',
        },
      }),
    });
  } catch {
    throw new ExtractorError('Photo scanner timed out. Please retry or use Paste/Type mode.', 504);
  }

  if (!resp.ok) {
    console.error(`Gemini upstream HTTP ${resp.status}`);
    if (resp.status === 429) {
      throw new ExtractorError('Photo scanner is busy right now. Try again shortly or use Paste/Type mode.', 429);
    }
    throw new ExtractorError('Photo scanner is temporarily unavailable. Try Paste/Type mode.', 502);
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw new ExtractorError('Photo scanner returned an unreadable response.', 502);
  }

  const candidate = data?.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') {
    throw new ExtractorError('Receipt was too long to scan in one shot. Crop to fewer items or use Paste/Type mode.', 422);
  }
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  // Skip thinking/thought parts emitted by Gemini 2.5 models
  const textPart = parts.find((p) => typeof p?.text === 'string' && !p.thought) || parts.find((p) => typeof p?.text === 'string');
  if (!textPart?.text) {
    throw new ExtractorError('No items could be extracted. Retake clearly or use Paste/Type mode.', 502);
  }
  return safeJsonParse(textPart.text);
}

async function extractWithOpenRouter(imageDataUrl, hints) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new ExtractorError(
      'Photo scanner is not configured yet. Please use Paste receipt text or Type manually.',
      503
    );
  }
  if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(imageDataUrl)) {
    throw new ExtractorError('Invalid image format.', 400);
  }
  const model = process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash';
  const safeHints = buildSafeHints(hints);

  let resp;
  try {
    resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: 4096,
        response_format: { type: 'json_object' },
        // Enforce strict zero-data-retention + no model training
        provider: { data_collection: 'deny', zdr: true, allow_fallbacks: false },
        messages: [
          { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Extract items and return only JSON. Hints: ${JSON.stringify(safeHints)}`,
              },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
      }),
    });
  } catch {
    throw new ExtractorError('Photo scanner timed out. Please retry or use Paste/Type mode.', 504);
  }

  if (!resp.ok) {
    console.error(`OpenRouter upstream HTTP ${resp.status}`);
    if (resp.status === 429) {
      throw new ExtractorError('Photo scanner is busy right now. Try again shortly.', 429);
    }
    throw new ExtractorError('Photo scanner is temporarily unavailable. Try Paste/Type mode.', 502);
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw new ExtractorError('Photo scanner returned an unreadable response.', 502);
  }
  const rawText = data?.choices?.[0]?.message?.content;
  if (!rawText) {
    throw new ExtractorError('No items could be extracted. Retake clearly or use Paste/Type mode.', 502);
  }
  return safeJsonParse(rawText);
}

export async function extractReceiptFromImage(imageDataUrl, hints = {}) {
  const today = getTodayIso();
  const mode = (process.env.RECEIPT_EXTRACTOR || 'gemini').toLowerCase();

  if (mode === 'openrouter') {
    const raw = await extractWithOpenRouter(imageDataUrl, hints);
    return sanitizeParsedDraft(raw, 'openrouter', hints.hintPurchaseDate || today);
  }
  const raw = await extractWithGemini(imageDataUrl, hints);
  return sanitizeParsedDraft(raw, 'gemini', hints.hintPurchaseDate || today);
}
