import { describe, expect, test } from 'bun:test';
import {
  ReceiptLineInputSchema,
  SaveReceiptRequestSchema,
  buildCacheKey,
  computeNetUnitPrice,
  evaluateEligibility,
  formatDateInTimeZone,
  isLikelyPiiLine,
  isValidCalendarDate,
  roundMoney,
  sanitizeParsedDraft,
  scrubPiiText,
} from '../src/index.js';
import { parsePastedReceiptText } from '../../../server/extractors.js';

describe('eligibility engine', () => {
  test('computes net price with instant savings subtracted and guards NaN', () => {
    expect(computeNetUnitPrice(29.99, 8.0)).toBe(21.99);
    expect(computeNetUnitPrice(10.0, 15.0)).toBe(0);
    expect(computeNetUnitPrice(NaN, 5)).toBe(0);
  });

  test('rounds half-away-from-zero properly', () => {
    expect(roundMoney(35.855)).toBe(35.86);
    expect(roundMoney(-1.005)).toBe(-1.01);
    expect(roundMoney(19.99 * 3)).toBe(59.97);
  });

  test('validates real Gregorian calendar dates', () => {
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(isValidCalendarDate('12/31/2026')).toBe(false);
  });

  test('converts UTC instants to America/New_York correctly', () => {
    // 2026-12-31T01:00:00Z is 2026-12-30 8:00 PM EST
    expect(formatDateInTimeZone('2026-12-31T01:00:00Z', 'America/New_York')).toBe('2026-12-30');
  });

  test('detects eligible warehouse drop with multi-quantity savings', () => {
    const res = evaluateEligibility({
      channel: 'warehouse',
      warehouseId: '1206',
      purchaseDate: '2026-12-15',
      qty: 2,
      unitPricePaid: 29.99,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 21.99,
      promoEnd: '2027-01-18T08:00:00Z',
      asOfDate: '2026-12-28',
    });
    expect(res.eligibleUntil).toBe('2027-01-14');
    expect(res.claimDeadline).toBe('2027-01-14');
    expect(res.daysLeft).toBe(17);
    expect(res.potentialSavings).toBe(16.0);
    expect(res.isDropFound).toBe(true);
    expect(res.isUrgent).toBe(false);
  });

  test('clamps claim deadline to active promoEnd before 30 days and marks urgent', () => {
    const res = evaluateEligibility({
      channel: 'warehouse',
      warehouseId: '1206',
      purchaseDate: '2026-12-20',
      qty: 1,
      unitPricePaid: 29.99,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 21.99,
      promoEnd: '2026-12-30T08:00:00Z',
      asOfDate: '2026-12-28',
    });
    expect(res.claimDeadline).toBe('2026-12-30');
    expect(res.daysLeft).toBe(2);
    expect(res.isUrgent).toBe(true);
    expect(res.isDropFound).toBe(true);
  });

  test('past promoEnd does NOT prematurely expire an open 30-day window', () => {
    const res = evaluateEligibility({
      channel: 'warehouse',
      warehouseId: '1206',
      purchaseDate: '2026-12-20',
      qty: 1,
      unitPricePaid: 29.99,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 29.99,
      promoEnd: '2026-12-25T08:00:00Z',
      asOfDate: '2026-12-28',
    });
    expect(res.isExpired).toBe(false);
    expect(res.claimDeadline).toBe('2027-01-19');
    expect(res.isUrgent).toBe(false);
  });

  test('zeroes potentialSavings when expired or qty <= 0', () => {
    const expired = evaluateEligibility({
      channel: 'online',
      warehouseId: null,
      purchaseDate: '2026-11-01',
      qty: 2,
      unitPricePaid: 50.0,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 35.0,
      asOfDate: '2026-12-28',
    });
    expect(expired.isExpired).toBe(true);
    expect(expired.isDropFound).toBe(false);
    expect(expired.potentialSavings).toBe(0);
  });

  test('normalizes leading zeros and separates channels in cache keys', () => {
    expect(buildCacheKey('warehouse', '1206', '0512599')).toBe('warehouse__1206__512599');
    expect(buildCacheKey('online', null, '512599')).toBe('online__online__512599');
    expect(() => buildCacheKey('warehouse', null, '512599')).toThrow();
  });
});

describe('PII scrubbing, ReDoS safety, and allow-list sanitizer', () => {
  test('scrubs membership numbers, card tails, emails, phones, and cashier names', () => {
    const raw = 'MEMBER 111845678901 VISA XXXX4321 AUTH 04829A joe@example.com (919) 555-1234';
    const out = scrubPiiText(raw);
    expect(out.text).not.toContain('111845678901');
    expect(out.text).not.toContain('4321');
    expect(out.text).not.toContain('04829A');
    expect(out.text).not.toContain('joe@example.com');
    expect(out.text).not.toContain('555-1234');
  });

  test('does NOT falsely drop real Costco products containing CHIP or CARD', () => {
    expect(isLikelyPiiLine('6262016 KS CHOC CHIP COOKIE 9.99 A')).toBe(false);
    expect(isLikelyPiiLine('1234567 GIFT CARD 100.00 N')).toBe(false);
    expect(isLikelyPiiLine('999999 SANDISK SD CARD 256GB 29.99 A')).toBe(false);
    expect(isLikelyPiiLine('MEMBER 111845678901')).toBe(true);
    expect(isLikelyPiiLine('DEBIT CARD XXXX4321')).toBe(true);
    expect(isLikelyPiiLine('CHIP READ APPROVED')).toBe(true);
  });

  test('executes in linear time on 20KB adversarial inputs (no ReDoS)', () => {
    const t0 = performance.now();
    scrubPiiText('MEMBER ' + ' '.repeat(19000));
    scrubPiiText('X'.repeat(20000));
    isLikelyPiiLine('1/1234 ' + '9'.repeat(19900));
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test('rejects 16-digit card numbers instead of silently truncating to 12 digits', () => {
    const res = ReceiptLineInputSchema.safeParse({
      itemNumber: '4111111111111111',
      name: 'Accident',
      qty: 1,
      unitPricePaid: 10,
    });
    expect(res.success).toBe(false);
  });

  test('enforces strict schemas and savings <= unitPricePaid', () => {
    expect(
      ReceiptLineInputSchema.safeParse({
        itemNumber: '1922924',
        name: 'Brita',
        qty: 1,
        unitPricePaid: 20,
        instantSavingsPerUnit: 25,
      }).success
    ).toBe(false);
    expect(
      SaveReceiptRequestSchema.safeParse({
        channel: 'warehouse',
        warehouseId: '1206',
        purchaseDate: '2026-02-30',
        inputMode: 'manual',
        items: [{ itemNumber: '512599', name: 'Towels', qty: 1, unitPricePaid: 20 }],
      }).success
    ).toBe(false);
  });

  test('drops unexpected fields and scrubs names before slicing', () => {
    const draft = sanitizeParsedDraft(
      {
        channel: 'online',
        warehouseId: '1206',
        purchaseDate: '2026-12-20',
        memberNumber: '111845678901',
        items: [
          {
            itemNumber: '1922924',
            name: 'BRITA PITCHER MEMBER 111845678901',
            qty: 1,
            unitPricePaid: 29.99,
            instantSavingsPerUnit: 8.0,
            taxable: true,
          },
        ],
      },
      'gemini',
      '2026-12-28'
    );
    expect(draft.warehouseId).toBeNull();
    expect(draft.items[0].name).not.toContain('111845678901');
    expect((draft as unknown as Record<string, unknown>).memberNumber).toBeUndefined();
  });
});

describe('paste receipt parser edge cases', () => {
  test('parses Costco 2-line qty, instant savings with leading zeros, tax codes, and preserves CHIP/CARD items', () => {
    const raw = `WHSE 1206
12/20/2026
MEMBER 111845678901
2 @ 12.99
6262016  KS CHOC CHIP COOKIE   25.98 A*
0000371234 /06262016            4.00-
1234567  KS PAPER / 512599     15.99 E
VISA XXXX4321
Promo valid 12/25/2026
SUB-TOTAL 37.97
SALES TAX 1.80`;
    const draft = parsePastedReceiptText(raw);
    expect(draft.warehouseId).toBe('1206');
    expect(draft.purchaseDate).toBe('2026-12-20'); // first date kept, promo date ignored
    expect(draft.subtotal).toBe(37.97);
    expect(draft.tax).toBe(1.8);
    expect(draft.items.length).toBe(2);
    expect(draft.items[0].qty).toBe(2);
    expect(draft.items[0].unitPricePaid).toBe(12.99);
    expect(draft.items[0].instantSavingsPerUnit).toBe(2.0); // $4 total / qty 2 = $2 ea
    expect(draft.items[1].itemNumber).toBe('1234567'); // slash in name NOT treated as discount
    expect(draft.scrubbedFields).toBeGreaterThanOrEqual(2);
  });
});
