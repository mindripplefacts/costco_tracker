/**
 * Shared PII detection & scrubbing rules.
 * Used both on the client (for future Tesseract.js redaction boxes)
 * and on the server (post-extraction safety net before Firestore writes).
 */

export const PII_LINE_KEYWORDS: readonly string[] = [
  'MEMBER',
  'MBR',
  'VISA',
  'MASTERCARD',
  'AMEX',
  'DISCOVER',
  'DEBIT',
  'EBT',
  'CHIP',
  'CONTACTLESS',
  'APPROVAL',
  'APPR',
  'AUTH',
  'AID',
  'TVR',
  'IAD',
  'TSI',
  'ARC',
  'SEQ',
  'REF',
  'ACCT',
  'ACCOUNT',
  'CARD',
  'OPERATOR',
  'CASHIER',
  'OP#',
  'TERM',
  'TERMINAL',
  'TRAN',
  'INVOICE',
  'INV#',
  'RESP',
];

// Standalone 10-19 digit runs (Costco membership numbers are 11-12 digits; PANs are 13-19)
const LONG_DIGIT_RUN_RE = /\b\d[\d -]{8,22}\d\b/g;

// Masked card tails like XXXX1234, **** 4321, ...9876
const MASKED_CARD_RE = /(?:X{2,}|\*{2,}|\.{3,})[\s-]*\d{2,6}\b/gi;

// Keyword + trailing identifier/value on the same line
const KEYWORD_VALUE_RE =
  /\b(?:MEMBER|MBR|AUTH|APPR|APPROVAL|AID|TVR|IAD|TSI|ARC|SEQ|REF|ACCT|CARD|OP#|OPERATOR|CASHIER|TERM|TRAN|INV#|INVOICE)\s*[:#]?\s*[A-Z0-9*-]+/gi;

export interface ScrubResult {
  text: string;
  redactedCount: number;
}

export function scrubPiiText(input: string): ScrubResult {
  let redactedCount = 0;
  let text = input;

  text = text.replace(MASKED_CARD_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(KEYWORD_VALUE_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(LONG_DIGIT_RUN_RE, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 10) {
      redactedCount += 1;
      return '[REDACTED]';
    }
    return match;
  });

  return { text: text.trim().replace(/\s{2,}/g, ' '), redactedCount };
}

export function isLikelyPiiLine(line: string): boolean {
  const upper = line.toUpperCase();
  if (PII_LINE_KEYWORDS.some((kw) => new RegExp(`\\b${kw.replace('#', '#?')}\\b`).test(upper))) {
    return true;
  }
  if (MASKED_CARD_RE.test(line)) {
    MASKED_CARD_RE.lastIndex = 0;
    return true;
  }
  // Only flag contiguous 10-20 digit runs (with optional spaces/hyphens),
  // never the sum of SKU + pack size + price on a valid item line.
  const runs = line.match(/\b\d[\d -]{8,22}\d\b/g) || [];
  if (runs.some((run) => {
    const len = run.replace(/\D/g, '').length;
    return len >= 10 && len <= 20;
  })) {
    return true;
  }
  return false;
}

/**
 * Valid Costco item numbers are numeric, typically 4 to 10 digits
 * (receipt SKUs are usually 5-7 digits; online catalog IDs up to 10).
 */
export function sanitizeItemNumber(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 12);
}

export function isValidItemNumber(raw: string): boolean {
  return /^\d{4,12}$/.test(raw);
}
