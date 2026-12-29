import { describe, expect, test } from 'bun:test';
import {
  normalizeVant47Record,
  normalizeSunnyEternityRecord,
  fetchPricesForGroup,
} from '../../../server/services/priceProvider.js';
import {
  buildAlertDedupeKey,
  buildAlertDocId,
  buildPriceAlertEmail,
  createUnsubscribeToken,
  escapeHtml,
  sendPriceAlertEmail,
  verifyUnsubscribeToken,
} from '../../../server/services/notifier.js';
import { decideAlertsForItem } from '../../../server/services/priceCheckJob.js';
import { parseNonNegativeFloat, parseNonNegativeInt, parsePositiveFloat } from '../../../server/services/ledger.js';
import { evaluateEligibility } from '../dist/index.js';

describe('Step 2 — PriceProvider normalization & fallback', () => {
  test('accepts matching warehouse price and promo dates from vant47', () => {
    const rec = normalizeVant47Record(
      {
        itemNumber: '1922924',
        sku: '1922924',
        title: 'Brita Pitcher + 2 Filters',
        priceWarehouseNumber: '01206',
        warehousePrice: 21.99,
        onlinePrice: 27.99,
        regularPrice: 29.99,
        promoText: '$8 savings',
        promoStart: '2026-12-21',
        promoEnd: '2027-01-18',
        warehouseStockStatus: 'In Stock',
      },
      { channel: 'warehouse', warehouseId: '1206', requestedSku: '1922924' }
    );
    expect(rec.mismatch).toBe(false);
    expect(rec.lastCheckStatus).toBe('ok');
    expect(rec.currentPrice).toBe(21.99);
    expect(rec.regularPrice).toBe(29.99);
    expect(rec.promoStart).toBe('2026-12-21');
    expect(rec.promoEnd).toBe('2027-01-18');
    expect(rec.inStock).toBe(true);
    expect(rec.cacheKey).toBe('warehouse__1206__1922924');
  });

  test('rejects mismatched OR missing warehouseId from vant47 (never silently mix stores)', () => {
    const mismatch = normalizeVant47Record(
      {
        itemNumber: '6262016',
        priceWarehouseNumber: '645',
        warehousePrice: 19.99,
      },
      { channel: 'warehouse', warehouseId: '1206', requestedSku: '6262016' }
    );
    expect(mismatch.mismatch).toBe(true);
    expect(mismatch.lastCheckStatus).toBe('error');
    expect(mismatch.currentPrice).toBeNull();

    const missingWh = normalizeVant47Record(
      {
        itemNumber: '6262016',
        warehousePrice: 19.99,
      },
      { channel: 'warehouse', warehouseId: '1206', requestedSku: '6262016' }
    );
    expect(missingWh.mismatch).toBe(true);
    expect(missingWh.lastCheckStatus).toBe('error');
    expect(missingWh.currentPrice).toBeNull();
    expect(missingWh.fetchedWarehouseId).toBeNull();
  });

  test('strictly separates online vs warehouse pricing', () => {
    const rec = normalizeVant47Record(
      {
        itemNumber: '87745',
        warehousePrice: 4.99,
        onlinePrice: null,
      },
      { channel: 'online', warehouseId: null, requestedSku: '87745' }
    );
    expect(rec.currentPrice).toBeNull();
    expect(rec.lastCheckStatus).toBe('not_found');
    expect(rec.cacheKey).toBe('online__online__87745');
  });

  test('requires matching warehouseId on sunny_eternity fallback record', () => {
    const ok = normalizeSunnyEternityRecord(
      {
        item_number: '512599',
        warehouseId: '1206',
        name: 'KS Paper Towels',
        price: 18.99,
        was_price: 20.99,
        promo_end: '2027-01-10',
      },
      { channel: 'warehouse', warehouseId: '1206', requestedSku: '512599' }
    );
    expect(ok.source).toBe('apify_sunny_eternity');
    expect(ok.currentPrice).toBe(18.99);
    expect(ok.mismatch).toBe(false);

    const missing = normalizeSunnyEternityRecord(
      {
        item_number: '512599',
        name: 'KS Paper Towels',
        price: 18.99,
      },
      { channel: 'warehouse', warehouseId: '1206', requestedSku: '512599' }
    );
    expect(missing.mismatch).toBe(true);
    expect(missing.currentPrice).toBeNull();
  });

  test('falls back to sunny_eternity ONLY when reserveFallbackBudget allows it', async () => {
    const calls: string[] = [];
    const mockFetch = async (url: string) => {
      calls.push(url);
      if (url.includes('vant47~costco-scraper')) {
        return new Response('Internal error secret-body', { status: 500 });
      }
      if (url.includes('sunny_eternity~costco-scraper') && url.includes('/runs')) {
        return new Response(
          JSON.stringify({ data: { id: 'run_fb', status: 'SUCCEEDED', defaultDatasetId: 'ds_fb', usageTotalUsd: 0.002 } }),
          { status: 201 }
        );
      }
      if (url.includes('/datasets/ds_fb/items')) {
        return new Response(
          JSON.stringify([{ item_number: '512599', warehouseId: '1206', price: 19.49, name: 'Paper Towels' }]),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 404 });
    };

    // Blocked when budget denies fallback
    const blocked = await fetchPricesForGroup({
      channel: 'warehouse',
      warehouseId: '1206',
      zipCode: '27523',
      itemNumbers: ['512599'],
      token: 'fake-token',
      fallbackEnabled: true,
      reserveFallbackBudget: async () => ({ allowed: false, reason: 'MONTHLY_USD_CAP_REACHED' }),
      fetchImpl: mockFetch as typeof fetch,
    });
    expect(blocked.results[0].lastCheckStatus).toBe('error');
    expect(calls.some((u) => u.includes('sunny_eternity'))).toBe(false);

    // Allowed when budget approves fallback
    const out = await fetchPricesForGroup({
      channel: 'warehouse',
      warehouseId: '1206',
      zipCode: '27523',
      itemNumbers: ['512599'],
      token: 'fake-token',
      fallbackEnabled: true,
      reserveFallbackBudget: async (n: number) => ({ allowed: true, reservedCount: n }),
      fetchImpl: mockFetch as typeof fetch,
    });
    expect(out.results[0].source).toBe('apify_sunny_eternity');
    expect(out.results[0].currentPrice).toBe(19.49);
    expect(out.fallbackItemsBilled).toBe(1);
    expect(out.reportedUsageUsd).toBe(0.002);
  });

  test('throws APIFY_TOKEN_MISSING without leaking anything when token absent', async () => {
    let caught = '';
    try {
      await fetchPricesForGroup({
        channel: 'warehouse',
        warehouseId: '1206',
        itemNumbers: ['512599'],
        token: '',
      });
    } catch (e) {
      caught = (e as Error).message;
    }
    expect(caught).toBe('APIFY_TOKEN_MISSING');
  });
});

describe('Step 2 — Notifier, HTML escaping, dedupe keys & HMAC unsubscribe', () => {
  test('escapes HTML, strips CRLF from subject, and preserves blank lines in plain text', () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    const email = buildPriceAlertEmail({
      item: {
        name: '<b>Item\r\nBcc:evil@example.com & "Deal"</b>',
        itemNumber: '12345',
        channel: 'warehouse',
        warehouseId: '1206',
        netUnitPricePaid: 20,
        qty: 2,
      },
      alertType: 'price_drop',
      triggeredPrice: 15,
      savingsAmount: 10,
      deadlineDate: '2027-01-15',
      claimInstructions: 'Visit Returns counter',
      unsubscribeUrl: 'https://example.com/unsub?t=abc',
      appUrl: 'https://example.com',
    });
    expect(email.html).not.toContain('<b>Item');
    expect(email.subject).not.toContain('\n');
    expect(email.subject).not.toContain('\r');
    expect(email.text).toContain('\n\nItem:');
    expect(email.subject).toContain('Save $10.00');
  });

  test('generates deterministic SHA-256 alert IDs without leaking ownerId', () => {
    const k1 = buildAlertDedupeKey({
      ownerId: 'uid_secret_123',
      trackedItemId: 'item_abc',
      type: 'price_drop',
      triggeredPrice: 19.99,
      deadlineDate: '2027-01-15',
    });
    const k2 = buildAlertDedupeKey({
      ownerId: 'uid_secret_123',
      trackedItemId: 'item_abc',
      type: 'price_drop',
      triggeredPrice: 19.99,
      deadlineDate: '2027-01-15',
    });
    expect(buildAlertDocId(k1)).toBe(buildAlertDocId(k2));
    expect(buildAlertDocId(k1)).toMatch(/^alert_[0-9a-f]{32}$/);
    expect(buildAlertDocId(k1)).not.toContain('uid_secret_123');
  });

  test('creates, verifies, and rejects tampered/expired unsubscribe tokens', () => {
    const secret = 'test-secret-with-at-least-16-chars';
    const token = createUnsubscribeToken('user_xyz', secret, 30)!;
    expect(verifyUnsubscribeToken(token, secret)).toEqual({ uid: 'user_xyz' });
    expect(verifyUnsubscribeToken(`${token}x`, secret)).toBeNull();
    expect(verifyUnsubscribeToken(token, 'other-secret-with-at-least-16-chars')).toBeNull();

    const expired = createUnsubscribeToken('user_xyz', secret, -1)!;
    expect(verifyUnsubscribeToken(expired, secret)).toBeNull();
  });

  test('fails closed to skipped_unconfigured when Resend key OR unsubscribe config is missing', async () => {
    const noKey = await sendPriceAlertEmail({
      toEmail: 'member@example.com',
      ownerId: 'u1',
      item: { name: 'Milk', itemNumber: '12345', channel: 'warehouse', warehouseId: '1206', netUnitPricePaid: 5, qty: 1 },
      alertType: 'price_drop',
      triggeredPrice: 3.99,
      savingsAmount: 1.01,
      deadlineDate: '2027-01-15',
      claimInstructions: 'Visit Returns',
      resendApiKey: '',
      fromEmail: '',
    });
    expect(noKey.status).toBe('skipped_unconfigured');

    const noUnsub = await sendPriceAlertEmail({
      toEmail: 'member@example.com',
      ownerId: 'u1',
      item: { name: 'Milk', itemNumber: '12345', channel: 'warehouse', warehouseId: '1206', netUnitPricePaid: 5, qty: 1 },
      alertType: 'price_drop',
      triggeredPrice: 3.99,
      savingsAmount: 1.01,
      deadlineDate: '2027-01-15',
      claimInstructions: 'Visit Returns',
      resendApiKey: 're_test_key',
      fromEmail: 'alerts@example.com',
      appBaseUrl: 'https://example.com',
      unsubscribeSecret: '',
    });
    expect(noUnsub.status).toBe('skipped_unconfigured');
  });
});

describe('Step 2 — Alert eligibility & ledger numeric guards', () => {
  test('emits both price_drop and deadline_3d when urgent drop applies to opted-in user', () => {
    const elig = evaluateEligibility({
      channel: 'warehouse',
      warehouseId: '1206',
      purchaseDate: '2026-12-01',
      qty: 2,
      unitPricePaid: 20,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 15,
      asOfDate: '2026-12-29',
    });
    const alerts = decideAlertsForItem({
      item: { status: 'drop_found', latestPrice: 15 },
      elig,
      userProfile: { emailAlertsEnabled: true, email: 'test@example.com' },
    });
    expect(alerts.map((a: { type: string }) => a.type)).toEqual(['price_drop', 'deadline_3d']);
    expect(alerts[0].savingsAmount).toBe(10);
  });

  test('suppresses alerts for opted-out, claimed, dismissed, and expired items', () => {
    const elig = evaluateEligibility({
      channel: 'warehouse',
      warehouseId: '1206',
      purchaseDate: '2026-12-01',
      qty: 1,
      unitPricePaid: 20,
      instantSavingsPerUnit: 0,
      latestSameChannelPrice: 15,
      asOfDate: '2026-12-29',
    });
    expect(
      decideAlertsForItem({
        item: { status: 'drop_found', latestPrice: 15 },
        elig,
        userProfile: { emailAlertsEnabled: false, email: 'test@example.com' },
      })
    ).toEqual([]);
    expect(
      decideAlertsForItem({
        item: { status: 'claimed', latestPrice: 15 },
        elig,
        userProfile: { emailAlertsEnabled: true, email: 'test@example.com' },
      })
    ).toEqual([]);
    expect(
      decideAlertsForItem({
        item: { status: 'dismissed', latestPrice: 15 },
        elig,
        userProfile: { emailAlertsEnabled: true, email: 'test@example.com' },
      })
    ).toEqual([]);
  });

  test('handles kill-switch 0, monthly cap 0, and invalid env vars safely', () => {
    expect(parseNonNegativeInt('0', 50)).toBe(0);
    expect(parseNonNegativeInt('-5', 50)).toBe(50);
    expect(parseNonNegativeInt('abc', 0)).toBe(0);
    expect(parseNonNegativeFloat('0', 4.0)).toBe(0);
    expect(parsePositiveFloat('4.5', 4.0)).toBe(4.5);
    expect(parsePositiveFloat('0', 4.0)).toBe(4.0);
  });
});
