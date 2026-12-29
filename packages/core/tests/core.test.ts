import { describe, expect, test } from 'bun:test';
import {
  buildCacheKey,
  computeNetUnitPrice,
  evaluateEligibility,
  sanitizeParsedDraft,
  scrubPiiText,
} from '../src/index.js';

describe('eligibility engine', () => {
  test('computes net price with instant savings subtracted', () => {
    expect(computeNetUnitPrice(29.99, 8.0)).toBe(21.99);
    expect(computeNetUnitPrice(10.0, 15.0)).toBe(0);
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
    // promoEnd (Jan 18) is after 30-day window (Jan 14), so claimDeadline stays Jan 14
    expect(res.claimDeadline).toBe('2027-01-14');
    expect(res.daysLeft).toBe(17);
    expect(res.unitDrop).toBe(8.0);
    expect(res.potentialSavings).toBe(16.0);
    expect(res.isDropFound).toBe(true);
    expect(res.isUrgent).toBe(false);
    expect(res.claimInstructions).toContain('#1206');
  });

  test('clamps claim deadline to promoEnd when promo ends before 30 days', () => {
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
    expect(res.eligibleUntil).toBe('2027-01-19');
    expect(res.claimDeadline).toBe('2026-12-30');
    expect(res.daysLeft).toBe(2);
    expect(res.isUrgent).toBe(true);
    expect(res.isDropFound).toBe(true);
  });

  test('marks expired after 30 days with no drop found', () => {
    const res = evaluateEligibility({
      channel: 'online',
      warehouseId: null,
      purchaseDate: '2026-11-01',
      qty: 1,
      unitPricePaid: 50.0,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 35.0,
      asOfDate: '2026-12-28',
    });
    expect(res.isExpired).toBe(true);
    expect(res.isDropFound).toBe(false);
    expect(res.claimInstructions).toContain('Costco.com');
  });

  test('builds channel-separated cache keys', () => {
    expect(buildCacheKey('warehouse', '1206', '512599')).toBe('warehouse__1206__512599');
    expect(buildCacheKey('online', null, '512599')).toBe('online__online__512599');
  });
});

describe('PII scrubbing and allow-list sanitizer', () => {
  test('scrubs membership numbers, card tails, and auth metadata', () => {
    const raw = 'MEMBER 111845678901 VISA XXXX4321 AUTH 04829A';
    const out = scrubPiiText(raw);
    expect(out.text).not.toContain('111845678901');
    expect(out.text).not.toContain('4321');
    expect(out.text).not.toContain('04829A');
    expect(out.redactedCount).toBeGreaterThanOrEqual(3);
  });

  test('drops unexpected fields and sanitizes names from AI draft', () => {
    const draft = sanitizeParsedDraft(
      {
        channel: 'warehouse',
        warehouseId: '1206',
        purchaseDate: '2026-12-20',
        memberNumber: '111845678901',
        cardLast4: '4321',
        items: [
          {
            itemNumber: '1922924',
            name: 'BRITA PITCHER MEMBER 111845678901',
            qty: 1,
            unitPricePaid: 29.99,
            instantSavingsPerUnit: 8.0,
            taxable: true,
          },
          {
            itemNumber: 'bad',
            name: 'Subtotal line',
            unitPricePaid: 21.99,
          },
        ],
      },
      'gemini',
      '2026-12-28'
    );
    expect(draft.items.length).toBe(1);
    expect(draft.items[0].name).not.toContain('111845678901');
    expect(draft.scrubbedFields).toBeGreaterThan(0);
    expect((draft as unknown as Record<string, unknown>).memberNumber).toBeUndefined();
    expect((draft as unknown as Record<string, unknown>).cardLast4).toBeUndefined();
  });
});
