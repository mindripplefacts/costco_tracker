import { describe, expect, test } from 'bun:test';
import { isLikelyPiiLine, scrubPiiText, parsePastedReceiptText } from '../dist/index.js';
import { buildAutoRedactionFromLines } from '../../../src/lib/receiptOcr.js';

describe('Real Costco receipt layout fixes (sanitized sample)', () => {
  test('extracts #380 header, ignores DOB/KEYED date, scrubs OM Member/AID/App#, merges duplicates, handles **** TOTAL and local liquor taxes', () => {
    const sample = [
      'COSTCO WHOLESALE',
      'Lincoln Park #380',
      '2746 N Clybourn Ave',
      '(773) 555-0199',
      'OM Member 111000000001',
      'E 1375333 FLOUR 12 LB 7.99 E',
      '6262016 **KS BATH** 18.73 A',
      '1239144 KS MALBEC 6.99 A',
      'CITY LIQUOR 0.18',
      'COUNTY LIQUO 0.09',
      '1239144 KS MALBEC 6.99 A',
      'CITY LIQUOR 0.18',
      'COUNTY LIQUO 0.09',
      '1562701 MF QN SHEETS 15.99 A',
      '0000278608 /1562701 3.00-A',
      '0000999999 /1375333 1.00 A', // OCR-dropped minus should be ignored as coupon ref, not added as fake item
      'Date of Birth = 04/15/85 KEYED',
      'SUBTOTAL 53.23',
      'TAX 4.10',
      '**** TOTAL 57.33',
      '12/28/2026',
      'XXXXXXXXXXXX9999 H',
      'AID: A0000000031010',
      'Seq# 1032 App#: 12345X',
      '1452518 SHOULD NOT PARSE AFTER TOTAL 10.79 A',
    ].join('\n');

    const draft = parsePastedReceiptText(sample);

    expect(draft.warehouseId).toBe('380');
    // Must pick 2026-12-28 (below TOTAL) and NOT 1985-04-15 (DOB line)
    expect(draft.purchaseDate).toBe('2026-12-28');

    // Should merge the two identical 1239144 lines into qty: 2, apply OCR-dropped-minus coupon to 1375333, and ignore post-TOTAL line
    expect(draft.items.length).toBe(4);
    const flour = draft.items.find((i) => i.itemNumber === '1375333')!;
    expect(flour.instantSavingsPerUnit).toBe(1.0);

    const bath = draft.items.find((i) => i.itemNumber === '6262016')!;
    expect(bath.name).toBe('KS BATH');

    const malbec = draft.items.find((i) => i.itemNumber === '1239144')!;
    expect(malbec.qty).toBe(2);
    expect(malbec.unitPricePaid).toBe(6.99);

    const sheets = draft.items.find((i) => i.itemNumber === '1562701')!;
    expect(sheets.instantSavingsPerUnit).toBe(3.0);

    // Local liquor tax lines accounted for -> no false subtotal warning
    expect(draft.warnings.some((w) => w.includes('subtotal'))).toBe(false);
    expect(draft.scrubbedFields).toBeGreaterThanOrEqual(4);
  });

  test('detects and scrubs OM Member, DOB/KEYED, Seq#, and App# lines', () => {
    expect(isLikelyPiiLine('OM Member 111000000001')).toBe(true);
    expect(isLikelyPiiLine('te of Birth = xx/xx/xx KEYED')).toBe(true);
    expect(isLikelyPiiLine('Seq# 1032 App#: 56492Z')).toBe(true);
    expect(scrubPiiText('OM Member 111000000001').text).not.toContain('111000000001');
  });

  test('auto-redaction helper places Member #, DOB, Phone, and Below TOTAL curtain with padding', () => {
    const lines = [
      { text: 'COSTCO WHOLESALE', confidence: 95, bbox: { x0: 120, y0: 40, x1: 680, y1: 120 } },
      { text: 'Lincoln Park #380', confidence: 90, bbox: { x0: 140, y0: 130, x1: 640, y1: 170 } },
      { text: '(773) 555-0199', confidence: 88, bbox: { x0: 200, y0: 210, x1: 560, y1: 245 } },
      { text: 'OM Member 111000000001', confidence: 91, bbox: { x0: 100, y0: 270, x1: 620, y1: 305 } },
      { text: '6262016 **KS BATH** 18.73 A', confidence: 92, bbox: { x0: 100, y0: 320, x1: 720, y1: 360 } },
      { text: 'Date of Birth = xx/xx/xx KEYED', confidence: 82, bbox: { x0: 100, y0: 420, x1: 700, y1: 455 } },
      { text: '**** TOTAL 18.73', confidence: 94, bbox: { x0: 100, y0: 700, x1: 720, y1: 745 } },
      { text: '12/28/2026', confidence: 93, bbox: { x0: 120, y0: 770, x1: 380, y1: 805 } },
      { text: 'AID: A0000000031010', confidence: 85, bbox: { x0: 100, y0: 820, x1: 620, y1: 860 } },
    ];
    const res = buildAutoRedactionFromLines(lines, 800, 1000, lines.map((l) => l.text).join('\n'));

    expect(res.totalFound).toBe(true);
    expect(res.memberFound).toBe(true);
    expect(res.overlays.some((o) => o.kind === 'auto_member')).toBe(true);
    expect(res.overlays.some((o) => o.kind === 'auto_dob')).toBe(true);
    expect(res.overlays.some((o) => o.kind === 'auto_phone')).toBe(true);
    const curtain = res.overlays.find((o) => o.kind === 'auto_total_curtain')!;
    expect(curtain.rect.x).toBe(0);
    expect(curtain.rect.w).toBe(1);
    expect(curtain.rect.y).toBeGreaterThan(0.74);
    expect(curtain.rect.y).toBeLessThan(0.77);

    // Purchase date and warehouse # extracted locally even though date sits below TOTAL!
    expect(res.ocrDraft?.warehouseId).toBe('380');
    expect(res.ocrDraft?.purchaseDate).toBe('2026-12-28');
    expect(res.ocrDraft?.items.length).toBe(1);
  });

  test('auto-redaction falls back safely to 80% curtain when TOTAL is missing', () => {
    const res = buildAutoRedactionFromLines(
      [{ text: '6262016 KS BATH 18.73 A', confidence: 80, bbox: { x0: 100, y0: 200, x1: 700, y1: 240 } }],
      800,
      1000,
      '6262016 KS BATH 18.73 A'
    );
    expect(res.totalFound).toBe(false);
    const curtain = res.overlays.find((o) => o.kind === 'auto_total_curtain')!;
    expect(curtain.rect.y).toBe(0.8);
  });
});
