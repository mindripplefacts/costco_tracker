/**
 * Shared PII detection & scrubbing rules (linear-time, ReDoS-safe).
 * Used on the client (future auto-redaction) and on the server
 * (post-extraction safety net before Firestore writes).
 */

export const MAX_LINE_LEN = 240;

// High-confidence payment/member keywords that almost never appear in grocery product names
const STRICT_PII_KEYWORDS: readonly string[] = [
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
  'APP#',
  'DOB',
  'BIRTH',
  'KEYED',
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

// Precompiled once at module load (avoids recompiling RegExp inside loops)
const STRICT_PII_MATCHERS: readonly { kw: string; re: RegExp }[] = STRICT_PII_KEYWORDS.map((kw) => ({
  kw,
  re: kw.endsWith('#')
    ? new RegExp(`(?:^|[^A-Z0-9])${kw.replace('#', '\\s*#')}`, 'i')
    : new RegExp(`(?:^|[^A-Z0-9])${kw.replace(/\s+/g, '\\s+')}(?:[^A-Z0-9]|$)`, 'i'),
}));

// Ambiguous words ("CARD", "CHIP", "DEBIT", "TERM", "REF", "OP#", "INV#", "APP")
// only treated as PII when paired with payment/receipt metadata context.
const CONTEXTUAL_PII_RE =
  /(?:^|\W)(?:OP#|INV#|TERM#|TRAN#|REF#|SEQ#|APP#?)\s*:?\s*[A-Z0-9]{2,}|(?:^|\W)(?:DEBIT|CREDIT)\s+(?:CARD|TEND|PURCHASE|XXXX|\*+)|(?:^|\W)(?:CHIP)\s+(?:READ|CARD|INSERT|TAP)|(?:DATE|TE)\s+OF\s+BIRTH/i;

// Non-backtracking keyword redaction (handles optional "OM "/"EXEC "/"GOLD STAR " prefix and up to 4 spaced digit groups)
const KEYWORD_VALUE_RE =
  /(?:^|(?<=\s))(?:(?:OM|WH|GS|EXEC|GOLD\s+STAR)\s+)?(?:MEMBER|MBR|AUTH|APPR|APPROVAL|APP#|AID|TVR|IAD|TSI|ARC|SEQ#|SEQ|REF|ACCT|ACCOUNT|OP#|OPERATOR|CASHIER|TERM|TERMINAL|TRAN|INV#|INVOICE|RESP)(?:[:#]{1,2}\s*|\s+)[^\s]+(?:\s+\d{2,6}(?=\s|$)){0,4}/gi;

// Multi-word cashier/operator names ("CASHIER JANE DOE" -> "[REDACTED]")
const PERSON_LINE_RE =
  /(?:^|(?<=\s))(?:CASHIER|OPERATOR|SHIP TO|BILL TO)(?:[:#]{1,2}\s*|\s+)[A-Za-z][A-Za-z .'-]{1,40}/gi;

// Email addresses (bounded & anchored to prevent O(n^2) backtracking even on untruncated strings)
const EMAIL_TEST_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/;
const EMAIL_GLOBAL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g;

// Phone numbers including parenthesized US formats and dot/dash/space separated 10-digit formats
const PHONE_TEST_RE = /(?:\+1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/;
const PHONE_GLOBAL_RE = /(?:\+1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g;

// Masked card tails: XXXX1234, **** 4321, ****1234A, **12345, XX 123456, *1234, x 1234, X-1234
// Excludes real Costco starred product lines like "**KS BATH** 18.73 A"
const MASKED_CARD_TEST_RE =
  /(?<![A-Za-z0-9])(?:[X*•#]{3,}|[X*•#]{2}(?=[- ]?\d{4,6}(?![0-9]))|[xX*](?=[- ]?\d{4}(?![0-9])))[- ]?\d{2,7}(?![0-9])/i;
const MASKED_CARD_GLOBAL_RE =
  /(?<![A-Za-z0-9])(?:[X*•#]{3,}|[X*•#]{2}(?=[- ]?\d{4,6}(?![0-9]))|[xX*](?=[- ]?\d{4}(?![0-9])))[- ]?\d{2,7}(?![0-9])/gi;

// Standalone 10-20 digit runs (bounded separators incl. dots to prevent ReDoS)
const LONG_DIGIT_RUN_TEST_RE = /(?<![0-9A-Za-z])\d(?:[-. ]?\d){9,19}(?![0-9A-Za-z])/;
const LONG_DIGIT_RUN_GLOBAL_RE = /(?<![0-9A-Za-z])\d(?:[-. ]?\d){9,19}(?![0-9A-Za-z])/g;

const PREFIXED_ID_TEST_RE = /\b[A-Z]\d{10,16}\b/i;
const PREFIXED_ID_GLOBAL_RE = /\b[A-Z]\d{10,16}\b/gi;

export interface ScrubResult {
  text: string;
  redactedCount: number;
}

export function scrubPiiText(input: string): ScrubResult {
  let redactedCount = 0;
  let text = String(input || '').slice(0, MAX_LINE_LEN * 2);

  text = text.replace(EMAIL_GLOBAL_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(PHONE_GLOBAL_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(MASKED_CARD_GLOBAL_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  // Run long digit runs BEFORE keyword redaction so spaced 12-16 digit numbers never leave trailing digits
  text = text.replace(LONG_DIGIT_RUN_GLOBAL_RE, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 10 && digitsOnly.length <= 20) {
      redactedCount += 1;
      return '[REDACTED]';
    }
    return match;
  });

  text = text.replace(PERSON_LINE_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(KEYWORD_VALUE_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  text = text.replace(PREFIXED_ID_GLOBAL_RE, () => {
    redactedCount += 1;
    return '[REDACTED]';
  });

  return { text: text.trim().replace(/\s{2,}/g, ' '), redactedCount };
}

export function isLikelyPiiLine(line: string): boolean {
  const safe = String(line || '').slice(0, MAX_LINE_LEN);
  const upper = safe.toUpperCase();

  for (const { kw, re } of STRICT_PII_MATCHERS) {
    if (upper.includes(kw) && re.test(upper)) {
      return true;
    }
  }

  if (CONTEXTUAL_PII_RE.test(safe)) return true;
  if (MASKED_CARD_TEST_RE.test(safe)) return true;
  if (EMAIL_TEST_RE.test(safe)) return true;
  if (PHONE_TEST_RE.test(safe)) return true;
  if (LONG_DIGIT_RUN_TEST_RE.test(safe)) return true;
  if (PREFIXED_ID_TEST_RE.test(safe)) return true;

  return false;
}

/**
 * Strips non-digits and leading zeros for canonical Costco item-number / warehouse matching.
 */
export function normalizeNumericId(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.replace(/^0+/, '') || digits;
}

export function normalizeItemNumber(raw: string): string {
  return normalizeNumericId(raw);
}

export function sanitizeItemNumber(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

/**
 * Valid Costco receipt SKUs are 4-8 digits; online catalog IDs up to 10 digits.
 * Rejects 11-12+ digits to avoid storing membership numbers.
 */
export function isValidItemNumber(raw: string): boolean {
  return /^\d{4,10}$/.test(raw);
}

const FUZZY_MEMBER_RE =
  /(?:^|[^a-z])(?:om|wh|gs|exec|g0ld|gold)?\s*(?:m[e3a][mrn]{1,2}b[e3]r|mbr|m[e3]rber|rnember|marnber|ber\s+1\d{4,}|(?:111|112)\s*\d{6,10})(?:$|[^a-z])/i;

/**
 * Aggressive Costco membership-line detector for noisy/tilted OCR output.
 * Matches fuzzy "Member" spellings and 10–14 digit runs starting with 111/112.
 */
export function isFuzzyMemberLine(line: string): boolean {
  const safe = String(line || '').slice(0, MAX_LINE_LEN);
  if (FUZZY_MEMBER_RE.test(safe)) return true;
  const digits = safe.replace(/\D/g, '');
  if (digits.length >= 10 && digits.length <= 14 && (digits.startsWith('111') || digits.startsWith('112'))) {
    return true;
  }
  return false;
}
