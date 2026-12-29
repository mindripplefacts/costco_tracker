/**
 * Shared PII detection & scrubbing rules (linear-time, ReDoS-safe).
 * Used on the client (future auto-redaction) and on the server
 * (post-extraction safety net before Firestore writes).
 */

const MAX_LINE_LEN = 240;

// High-confidence payment/member keywords that almost never appear in grocery product names
const STRICT_PII_LINE_KEYWORDS: readonly string[] = [
  'MEMBER',
  'MBR',
  'VISA',
  'MASTERCARD',
  'AMEX',
  'DISCOVER',
  'EBT',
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
  'ACCT',
  'ACCOUNT',
  'OPERATOR',
  'CASHIER',
  'TERMINAL',
  'INVOICE',
  'RESP',
  'SHIP TO',
  'BILL TO',
  'LOYALTY',
];

// Ambiguous words ("CARD", "CHIP", "DEBIT", "TERM", "REF", "OP#", "INV#", "ORDER")
// only treated as PII when paired with payment/receipt metadata context.
const CONTEXTUAL_PII_RE =
  /(?:^|\W)(?:OP#|INV#|TERM#|TRAN#|REF#)\s*\d|(?:^|\W)(?:DEBIT|CREDIT)\s+(?:CARD|TEND|PURCHASE|XXXX|\*+)|(?:^|\W)(?:CHIP)\s+(?:READ|CARD|INSERT|TAP)/i;

// Non-backtracking keyword redaction (single separator class, no adjacent \s*)
const KEYWORD_VALUE_RE =
  /(?:^|(?<=\s))(?:MEMBER|MBR|AUTH|APPR|APPROVAL|AID|TVR|IAD|TSI|ARC|SEQ|REF|ACCT|ACCOUNT|OP#|OPERATOR|CASHIER|TERM|TERMINAL|TRAN|INV#|INVOICE|RESP)(?:[:#]{1,2}\s*|\s+)[^\s]+/gi;

// Multi-word cashier/operator names ("CASHIER JANE DOE" -> "[REDACTED]")
const PERSON_LINE_RE = /(?:^|(?<=\s))(?:CASHIER|OPERATOR|SHIP TO|BILL TO)(?:[:#]{1,2}\s*|\s+)[A-Za-z][A-Za-z .'-]{1,40}/gi;

// Email addresses
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Phone numbers including parenthesized US formats like (919) 555-1234
const PHONE_RE = /(?:\+1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g;

// Masked card tails: XXXX1234, **** 4321, ••••1234, ####1234, x1234
const MASKED_CARD_TEST_RE = /(?:[X*•#]{2,}|x(?=\d{4}\b))[- ]?\d{2,6}\b/i;
const MASKED_CARD_GLOBAL_RE = /(?:[X*•#]{2,}|x(?=\d{4}\b))[- ]?\d{2,6}\b/gi;

// Standalone 10-20 digit runs (with optional single space/hyphen separators, bounded to prevent ReDoS)
const LONG_DIGIT_RUN_RE = /(?<![0-9A-Za-z])\d(?:[- ]?\d){9,19}(?![0-9A-Za-z])/g;

export interface ScrubResult {
  text: string;
  redactedCount: number;
}

export function scrubPiiText(input: string): ScrubResult {
  let redactedCount = 0;
  // Cap length to guarantee linear execution time on untrusted input
  let text = String(input || '').slice(0, MAX_LINE_LEN * 2);

  text = text.replace(EMAIL_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(PHONE_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(MASKED_CARD_GLOBAL_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(PERSON_LINE_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(KEYWORD_VALUE_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(LONG_DIGIT_RUN_RE, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 10 && digitsOnly.length <= 20) {
      redactedCount += 1;
      return '[REDACTED]';
    }
    return match;
  });

  // Also catch member-prefixed runs like M111845678901
  text = text.replace(/\b[A-Z]\d{10,16}\b/gi, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  return { text: text.trim().replace(/\s{2,}/g, ' '), redactedCount };
}

export function isLikelyPiiLine(line: string): boolean {
  const safe = String(line || '').slice(0, MAX_LINE_LEN);
  const upper = safe.toUpperCase();

  for (const kw of STRICT_PII_LINE_KEYWORDS) {
    if (upper.includes(kw)) {
      const escaped = kw.replace(/\s+/g, '\\s+');
      if (new RegExp(`(?:^|[^A-Z0-9])${escaped}(?:[^A-Z0-9]|$)`, 'i').test(upper)) {
        return true;
      }
    }
  }

  if (CONTEXTUAL_PII_RE.test(safe)) return true;
  if (MASKED_CARD_TEST_RE.test(safe)) return true;
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(safe)) return true;
  if (/(?:\+1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}/.test(safe)) return true;

  // Contiguous 10-20 digit runs (never sums digits across SKU + pack size + price)
  const digitRuns = safe.match(/(?<![0-9])\d(?:[- ]?\d){9,19}(?![0-9])/g) || [];
  if (digitRuns.length > 0) return true;

  if (/\b[A-Z]\d{10,16}\b/i.test(safe)) return true;

  return false;
}

/**
 * Strips non-digits and leading zeros for canonical Costco item-number matching.
 * Returns raw trimmed digits if all zeros.
 */
export function normalizeItemNumber(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.replace(/^0+/, '') || digits;
}

export function sanitizeItemNumber(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

/**
 * Valid Costco receipt SKUs are typically 4-8 digits; online catalog IDs up to 10 digits.
 * Rejects 11-12+ digit strings by default on warehouse lines to avoid storing membership numbers.
 */
export function isValidItemNumber(raw: string): boolean {
  return /^\d{4,10}$/.test(raw);
}
