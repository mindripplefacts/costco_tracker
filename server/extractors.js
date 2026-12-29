/**
 * Swappable ReceiptExtractor adapters:
 *   - gemini: Gemini AI Studio API (default for MVP; uses GEMINI_API_KEY)
 *   - openrouter: OpenRouter ZDR/no-training endpoint (1-env-var swap later via OPENROUTER_API_KEY)
 *   - paste: Deterministic local parser for copied/typed receipt text (zero external API needed)
 *
 * Security: Never logs raw images, raw AI text, or API keys.
 */

import { isLikelyPiiLine, sanitizeItemNumber, sanitizeParsedDraft } from '../packages/core/dist/index.js';

const EXTRACTION_SYSTEM_PROMPT = `You extract purchased line items from a Costco warehouse receipt OR Costco.com online order.
PRIVACY RULES — STRICT:
- NEVER extract, repeat, or include membership numbers, credit/debit card numbers, last 4 digits, auth/approval/AID/TVR/IAD/TSI/SEQ/REF codes, barcodes, cashier/operator names, or email addresses.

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
      "itemNumber": "digits only",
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
- Costco instant-savings discount lines usually appear right below an item with a negative price (e.g., "0000371234 / -4.00" or "4.00-"). Attach that discount to the preceding item's instantSavingsPerUnit (per unit, positive number) — do NOT emit discount lines as separate items.
- Ignore SUBTOTAL, TAX, TOTAL, CHANGE, TEND, deposit/bottle fee headers, and payment lines.
- If the same item appears with quantity > 1 on a single line (e.g., "2 @ 12.99"), set qty=2 and unitPricePaid=12.99.`;

function stripJsonFences(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/**
 * Deterministic fallback parser for pasted text lines such as:
 *   6262016  KS BATH TISSUE 30CT  20.99 A
 *   0000371234 /6262016            4.00-
 *   512599 | KS Paper Towels | 20.79 | 0
 */
export function parsePastedReceiptText(rawText, hints = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let warehouseId = hints.hintWarehouseId || null;
  let purchaseDate = hints.hintPurchaseDate || today;
  const channel = hints.hintChannel || (/costco\.com|order\s*#|shipping/i.test(rawText) ? 'online' : 'warehouse');
  let subtotal = null;
  let tax = null;
  const items = [];
  const warnings = [];
  let scrubbedPiiLines = 0;

  for (const line of lines) {
    // Detect warehouse number from header if present
    const whMatch = line.match(/\b(?:WHSE|WAREHOUSE)\s*#?\s*(\d{2,5})\b/i);
    if (whMatch && !warehouseId) {
      warehouseId = whMatch[1];
      continue;
    }
    const dateMatch = line.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
    if (dateMatch && !hints.hintPurchaseDate && /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(line)) {
      const m = dateMatch[1].padStart(2, '0');
      const d = dateMatch[2].padStart(2, '0');
      const y = dateMatch[3].length === 2 ? `20${dateMatch[3]}` : dateMatch[3];
      purchaseDate = `${y}-${m}-${d}`;
    }

    // Subtotal / tax extraction
    const subMatch = line.match(/^SUBTOTAL\s+\$?([\d,]+\.\d{2})/i);
    if (subMatch) {
      subtotal = Number(subMatch[1].replace(/,/g, ''));
      continue;
    }
    const taxMatch = line.match(/^TAX\s+\$?([\d,]+\.\d{2})/i);
    if (taxMatch) {
      tax = Number(taxMatch[1].replace(/,/g, ''));
      continue;
    }
    if (/^(TOTAL|CHANGE|TEND|DEBIT|CREDIT|AMOUNT)\b/i.test(line)) {
      continue;
    }

    // Instant savings discount line: e.g. "0000371234 / 6262016  4.00-" or "-4.00"
    const discountMatch = line.match(/^(?:\d+\s*\/\s*(\d{4,12})\s+)?(?:[-$])?([\d,]+\.\d{2})-$/) ||
      line.match(/^(?:\d+\s*\/\s*(\d{4,12})\s+)-\$?([\d,]+\.\d{2})$/) ||
      line.match(/^.*\/\s*(\d{4,12})\s+.*?-?\$?([\d,]+\.\d{2})-?\s*$/);
    if (discountMatch && items.length > 0 && (line.includes('-') || line.includes('/'))) {
      const amt = Number(discountMatch[2].replace(/,/g, ''));
      const refSku = discountMatch[1] ? sanitizeItemNumber(discountMatch[1]) : null;
      const target = refSku
        ? [...items].reverse().find((it) => it.itemNumber === refSku)
        : items[items.length - 1];
      if (target && Number.isFinite(amt) && amt > 0) {
        target.instantSavingsPerUnit = Math.min(
          target.unitPricePaid,
          Math.round((target.instantSavingsPerUnit + amt / Math.max(1, target.qty)) * 100) / 100
        );
        continue;
      }
    }

    // Drop PII lines before any item parsing
    if (isLikelyPiiLine(line)) {
      scrubbedPiiLines += 1;
      continue;
    }

    // Pipe-delimited format: itemNumber | name | price | savings(opt) | qty(opt)
    if (line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim());
      if (parts.length >= 3) {
        const sku = sanitizeItemNumber(parts[0]);
        const price = Number(parts[2].replace(/[$,]/g, ''));
        const savings = parts[3] ? Number(parts[3].replace(/[$,]/g, '')) || 0 : 0;
        const qty = parts[4] ? Math.max(1, parseInt(parts[4], 10) || 1) : 1;
        if (sku.length >= 4 && Number.isFinite(price) && price > 0) {
          items.push({
            itemNumber: sku,
            name: parts[1],
            qty,
            unitPricePaid: price,
            instantSavingsPerUnit: savings,
            taxable: false,
            confidence: 0.98,
          });
          continue;
        }
      }
    }

    // Standard Costco thermal line: [E] 6262016 KS BATH TISSUE 30CT 20.99 [A|N|Y]
    const itemMatch = line.match(
      /^(?:[E*]\s+)?(\d{4,12})\s+(.+?)\s+\$?([\d,]+\.\d{2})(?:\s+([ANYT]))?$/i
    );
    if (itemMatch) {
      const sku = sanitizeItemNumber(itemMatch[1]);
      const name = itemMatch[2].trim();
      const price = Number(itemMatch[3].replace(/,/g, ''));
      const taxFlag = (itemMatch[4] || '').toUpperCase();
      if (sku.length >= 4 && Number.isFinite(price) && price > 0) {
        items.push({
          itemNumber: sku,
          name,
          qty: 1,
          unitPricePaid: price,
          instantSavingsPerUnit: 0,
          taxable: taxFlag === 'A' || taxFlag === 'T' || taxFlag === 'Y',
          confidence: 0.9,
        });
      }
    }
  }

  if (items.length === 0) {
    warnings.push('No valid item lines matched. Try format: 6262016  KS BATH TISSUE  20.99');
  }

  const draft = sanitizeParsedDraft(
    { channel, warehouseId, purchaseDate, subtotal, tax, items, warnings },
    'paste',
    today
  );
  draft.scrubbedFields += scrubbedPiiLines;
  return draft;
}

async function extractWithGemini(imageDataUrl, hints) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured yet. Use Type / Paste mode or configure GEMINI_API_KEY.');
  }
  const match = imageDataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/);
  if (!match) {
    throw new Error('Invalid image format');
  }
  const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const base64Data = match[2];
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  const hintText = [
    hints.hintChannel ? `Channel hint: ${hints.hintChannel}` : '',
    hints.hintWarehouseId ? `Warehouse ID hint: ${hints.hintWarehouseId}` : '',
    hints.hintPurchaseDate ? `Purchase date hint: ${hints.hintPurchaseDate}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const resp = await fetch(url, {
    method: 'POST',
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
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Receipt parser API returned HTTP ${resp.status}: ${errText.slice(0, 180)}`);
  }

  const data = await resp.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error('Receipt parser returned an empty response. Try retaking the photo or using Type / Paste mode.');
  }
  return JSON.parse(stripJsonFences(rawText));
}

async function extractWithOpenRouter(imageDataUrl, hints) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not configured yet.');
  }
  const model = process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash';
  const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      provider: { data_collection: 'deny' }, // zero-data-retention preference
      messages: [
        { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Extract items and return only JSON. Hints: ${JSON.stringify(hints)}`,
            },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OpenRouter returned HTTP ${resp.status}: ${errText.slice(0, 180)}`);
  }
  const data = await resp.json();
  const rawText = data?.choices?.[0]?.message?.content;
  if (!rawText) {
    throw new Error('OpenRouter returned an empty response.');
  }
  return JSON.parse(stripJsonFences(rawText));
}

export async function extractReceiptFromImage(imageDataUrl, hints = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const mode = (process.env.RECEIPT_EXTRACTOR || 'gemini').toLowerCase();

  if (mode === 'openrouter') {
    const raw = await extractWithOpenRouter(imageDataUrl, hints);
    return sanitizeParsedDraft(raw, 'openrouter', hints.hintPurchaseDate || today);
  }
  const raw = await extractWithGemini(imageDataUrl, hints);
  return sanitizeParsedDraft(raw, 'gemini', hints.hintPurchaseDate || today);
}
