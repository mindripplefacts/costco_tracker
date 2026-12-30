import { describe, expect, test } from 'bun:test';
import {
  isFuzzyMemberLine,
  isLikelyPiiLine,
  parseOcrReceiptText,
  parsePastedReceiptText,
  scrubPiiText,
} from '../dist/index.js';
import {
  buildAutoRedactionFromLines,
  extractOcrLines,
  mapOcrBboxToOriginal,
} from '../../../src/lib/receiptOcr.js';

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

  test('Gate 2 regression: TOTAL NUMBER OF ITEMS SOLD never triggers totalFound above payment lines', () => {
    const lines = [
      { text: '6262016 KS BATH 18.73 A', confidence: 90, bbox: { x0: 100, y0: 200, x1: 700, y1: 240 } },
      { text: 'T0TAL 18.73', confidence: 40, bbox: { x0: 100, y0: 400, x1: 700, y1: 440 } }, // garbled TOTAL
      { text: 'VISA ****1234', confidence: 90, bbox: { x0: 100, y0: 500, x1: 500, y1: 540 } },
      { text: 'TOTAL NUMBER OF ITEMS SOLD = 1', confidence: 92, bbox: { x0: 100, y0: 700, x1: 700, y1: 740 } },
    ];
    const res = buildAutoRedactionFromLines(lines, 800, 1000, lines.map((l) => l.text).join('\n'));
    expect(res.totalFound).toBe(false);
    const curtain = res.overlays.find((o) => o.kind === 'auto_total_curtain')!;
    expect(curtain.rect.y).toBeLessThanOrEqual(0.5); // clamped safely above VISA line!
  });

  test('Gate 2/5 regression: spaced Member #, masked card edges, dot phone, and linear-time email regex', () => {
    expect(scrubPiiText('MEMBER 111 812 345 678').text).not.toMatch(/\d{3}/);
    expect(scrubPiiText('MEMBER 1118 1234 5678').text).not.toMatch(/\d{4}/);
    expect(isLikelyPiiLine('**12345')).toBe(true);
    expect(isLikelyPiiLine('XX 123456')).toBe(true);
    expect(isLikelyPiiLine('x 1234')).toBe(true);
    expect(isLikelyPiiLine('X-1234')).toBe(true);
    expect(isLikelyPiiLine('****1234A')).toBe(true);
    expect(isLikelyPiiLine('919.555.1234')).toBe(true);
    expect(isLikelyPiiLine('**KS BATH** 18.73 A')).toBe(false);

    const t0 = performance.now();
    isLikelyPiiLine('x'.repeat(240) + '@');
    expect(performance.now() - t0).toBeLessThan(20);
  });

  test('v0.4.2: isFuzzyMemberLine catches OCR-garbled member headers and 111/112 digit runs without false positives', () => {
    expect(isFuzzyMemberLine('04 Member 111000000001')).toBe(true);
    expect(isFuzzyMemberLine('Mernber 111000000001')).toBe(true);
    expect(isFuzzyMemberLine('rnember 111000000001')).toBe(true);
    expect(isFuzzyMemberLine('mbr 112000000001')).toBe(true);
    expect(isFuzzyMemberLine('ber 1110000000')).toBe(true);
    expect(isFuzzyMemberLine('111 917 912 380')).toBe(true);
    expect(isFuzzyMemberLine('6262016 KS BATH 18.73 A')).toBe(false);
    expect(isFuzzyMemberLine('1239144 KS MALBEC 6.99 A')).toBe(false);
    expect(isFuzzyMemberLine('SUBTOTAL 53.23')).toBe(false);
  });

  test('v0.4.2: parseOcrReceiptText repairs tilted thermal OCR artifacts and discount flags', () => {
    const noisy = [
      '» 4 E 1072687 PURE VANILLA ~~ 11.93 E',
      'TE 1462714 KSJORG A2 FR 12.45 E',
      '“TE 905061 KS BRCON / 14.95 E',
      '1562701 MF QN SHEETS 15.99 £',
      '0000278608 /1562701 3.00-R',
      '| **** TOTA1 52.32',
    ].join('\n');

    const draft = parseOcrReceiptText(noisy);
    expect(draft.items.length).toBe(4);
    expect(draft.items.map((i) => i.itemNumber)).toEqual(['1072687', '1462714', '905061', '1562701']);
    expect(draft.items.find((i) => i.itemNumber === '1562701')?.instantSavingsPerUnit).toBe(3.0);
    expect(draft.items.find((i) => i.itemNumber === '1562701')?.taxable).toBe(false);
  });

  test('v0.4.2: geometric Member # auto-guard masks the line right above item #1 when fuzzy Member OCR misses', () => {
    const lines = [
      { text: '04 ??? ## ##', confidence: 22, bbox: { x0: 100, y0: 250, x1: 620, y1: 285 } },
      { text: '6262016 KS BATH 18.73 A', confidence: 85, bbox: { x0: 100, y0: 310, x1: 720, y1: 350 } },
      { text: 'TOTAL 18.73', confidence: 70, bbox: { x0: 100, y0: 680, x1: 640, y1: 720 } },
    ];
    const res = buildAutoRedactionFromLines(lines, 800, 1000, lines.map((l) => l.text).join('\n'));
    expect(res.memberFound).toBe(true);
    expect(res.totalFound).toBe(true);
    const guard = res.overlays.find((o) => o.kind === 'auto_member');
    expect(guard?.label).toBe('Member # (auto-guard)');
    expect(guard!.rect.y).toBeLessThan(0.31);
  });

  test('v0.4.2: extractOcrLines flattens tesseract.js v7 nested blocks/paragraphs/lines', () => {
    const v7Page = {
      text: 'line A\nline B',
      blocks: [
        {
          paragraphs: [
            {
              lines: [
                { text: 'line A', confidence: 90, bbox: { x0: 10, y0: 20, x1: 200, y1: 45 } },
                { text: 'line B', confidence: 80, bbox: { x0: 10, y0: 60, x1: 200, y1: 85 } },
              ],
            },
          ],
        },
      ],
    };
    expect(extractOcrLines(v7Page).length).toBe(2);
    expect(extractOcrLines(v7Page)[1].text).toBe('line B');
    expect(extractOcrLines({ lines: [{ text: 'legacy' }] }).length).toBe(1);
    expect(extractOcrLines(null)).toEqual([]);
  });

  test('v0.4.2: mapOcrBboxToOriginal accounts for crop offset and 12° deskew rotation', () => {
    const baseMeta = {
      origW: 1000,
      origH: 2000,
      cropX: 100,
      cropY: 200,
      cropW: 500,
      cropH: 1000,
      outW: 1000,
      outH: 2000,
      scale: 2,
      angleDeg: 0,
    };
    const bbox = { x0: 200, y0: 200, x1: 800, y1: 260 };
    const straight = mapOcrBboxToOriginal(bbox, 1000, 2000, baseMeta);
    const tilted = mapOcrBboxToOriginal(bbox, 1000, 2000, { ...baseMeta, angleDeg: 12 });

    for (const r of [straight, tilted]) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(1);
      expect(r.y + r.h).toBeLessThanOrEqual(1);
    }
    // Crop starts at y=200/2000=0.1, bbox starts at y=100/2000=0.05 -> ~0.15 unrotated
    expect(straight.y).toBeGreaterThan(0.12);
    expect(straight.y).toBeLessThan(0.17);
    // Rotation expands axis-aligned bounding box vertically
    expect(tilted.h).toBeGreaterThan(straight.h);
  });
});
