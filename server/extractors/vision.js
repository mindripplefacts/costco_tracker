import {
  getTodayIso,
  isValidCalendarDate,
  sanitizeParsedDraft,
} from '../../packages/core/dist/index.js';
import { logEvent } from '../logger.js';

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
  constructor(message, statusCode = 502, code = 'EXTRACTOR_ERROR') {
    super(message);
    this.name = 'ExtractorError';
    this.statusCode = statusCode;
    this.code = code;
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
    throw new ExtractorError(
      'Could not read items from the photo. Please retake clearly or use Paste/Type mode.',
      502,
      'INVALID_MODEL_JSON'
    );
  }
}

async function extractWithGemini(imageDataUrl, hints) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new ExtractorError(
      'Photo scanner is not configured yet. Please use Paste receipt text or Type manually.',
      503,
      'SCANNER_NOT_CONFIGURED'
    );
  }
  const match = imageDataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw new ExtractorError('Invalid image format.', 400, 'INVALID_IMAGE');
  }
  const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const base64Data = match[2];
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const hintText = Object.entries(buildSafeHints(hints))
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
    throw new ExtractorError('Photo scanner timed out. Please retry or use Paste/Type mode.', 504, 'TIMEOUT');
  }

  if (!resp.ok) {
    logEvent('WARNING', 'gemini_upstream_error', { status: resp.status });
    if (resp.status === 429) {
      throw new ExtractorError('Photo scanner is busy right now. Try again shortly or use Paste/Type mode.', 429, 'RATE_LIMITED');
    }
    throw new ExtractorError('Photo scanner is temporarily unavailable. Try Paste/Type mode.', 502, 'UPSTREAM_ERROR');
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw new ExtractorError('Photo scanner returned an unreadable response.', 502, 'UPSTREAM_BAD_JSON');
  }

  const candidate = data?.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') {
    throw new ExtractorError('Receipt was too long to scan in one shot. Crop to fewer items or use Paste/Type mode.', 422, 'TRUNCATED');
  }
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const textPart = parts.find((p) => typeof p?.text === 'string' && !p.thought) || parts.find((p) => typeof p?.text === 'string');
  if (!textPart?.text) {
    throw new ExtractorError('No items could be extracted. Retake clearly or use Paste/Type mode.', 502, 'EMPTY_RESPONSE');
  }
  return safeJsonParse(textPart.text);
}

async function extractWithOpenRouter(imageDataUrl, hints) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new ExtractorError(
      'Photo scanner is not configured yet. Please use Paste receipt text or Type manually.',
      503,
      'SCANNER_NOT_CONFIGURED'
    );
  }
  if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(imageDataUrl)) {
    throw new ExtractorError('Invalid image format.', 400, 'INVALID_IMAGE');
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
    throw new ExtractorError('Photo scanner timed out. Please retry or use Paste/Type mode.', 504, 'TIMEOUT');
  }

  if (!resp.ok) {
    logEvent('WARNING', 'openrouter_upstream_error', { status: resp.status });
    if (resp.status === 429) {
      throw new ExtractorError('Photo scanner is busy right now. Try again shortly.', 429, 'RATE_LIMITED');
    }
    throw new ExtractorError('Photo scanner is temporarily unavailable. Try Paste/Type mode.', 502, 'UPSTREAM_ERROR');
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw new ExtractorError('Photo scanner returned an unreadable response.', 502, 'UPSTREAM_BAD_JSON');
  }
  const rawText = data?.choices?.[0]?.message?.content;
  if (!rawText) {
    throw new ExtractorError('No items could be extracted. Retake clearly or use Paste/Type mode.', 502, 'EMPTY_RESPONSE');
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
