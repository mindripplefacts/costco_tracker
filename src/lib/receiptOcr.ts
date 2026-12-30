import type { ParsedReceiptDraft } from '@core/types';
import { isLikelyPiiLine } from '@core/pii';
import { parsePastedReceiptText } from '@core/paste';

export interface NormalizedRect {
  x: number; // 0..1
  y: number;
  w: number;
  h: number;
}

export type OverlayKind = 'auto_member' | 'auto_dob' | 'auto_phone' | 'auto_total_curtain' | 'manual';

export interface RedactionOverlay {
  id: string;
  kind: OverlayKind;
  label: string;
  rect: NormalizedRect;
}

export interface AutoRedactResult {
  overlays: RedactionOverlay[];
  suggestedCrop: NormalizedRect;
  totalFound: boolean;
  memberFound: boolean;
  ocrDraft: ParsedReceiptDraft | null;
  ocrConfidence: number;
}

const MAX_OCR_WIDTH = 1400;
const TOTAL_RE = /^\**\s*(?:TOTAL|AMOUNT\s+DUE)\b/i;
const MEMBER_RE = /\b(?:OM|WH|GS|EXEC|GOLD\s+STAR)?\s*(?:MEMBER|MBR)\b/i;
const DOB_RE = /\b(?:DOB|DATE\s+OF\s+BIRTH|TE\s+OF\s+BIRTH|KEYED)\b/i;
const PHONE_RE = /(?:\+1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/;
const COSTCO_HEADER_RE = /\bCOSTCO\b/i;

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function makeOcrCanvas(img: HTMLImageElement): { canvas: HTMLCanvasElement; width: number; height: number } | null {
  const scale = Math.min(1, MAX_OCR_WIDTH / Math.max(1, img.naturalWidth));
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.drawImage(img, 0, 0, width, height);

  // Grayscale + mild contrast stretch improves thermal receipt legibility on phone cameras
  try {
    const imgData = ctx.getImageData(0, 0, width, height);
    const d = imgData.data;
    let minL = 255;
    let maxL = 0;
    for (let i = 0; i < d.length; i += 16) {
      const lum = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
      if (lum < minL) minL = lum;
      if (lum > maxL) maxL = lum;
    }
    const span = Math.max(40, maxL - minL);
    for (let i = 0; i < d.length; i += 4) {
      const lum = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      const stretched = Math.min(255, Math.max(0, ((lum - minL) * 255) / span));
      d[i] = stretched;
      d[i + 1] = stretched;
      d[i + 2] = stretched;
    }
    ctx.putImageData(imgData, 0, 0);
  } catch {
    // Fallback to raw canvas if getImageData fails
  }

  return { canvas, width, height };
}

interface OcrLineLike {
  text?: string;
  confidence?: number;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
}

/**
 * Computes auto-redaction boxes + local sanitized draft from OCR lines.
 * Pure helper exported for easy testing.
 */
export function buildAutoRedactionFromLines(
  lines: OcrLineLike[],
  imgW: number,
  imgH: number,
  rawText: string
): AutoRedactResult {
  const overlays: RedactionOverlay[] = [];
  let totalBottomY: number | null = null;
  let memberFound = false;
  let headerTopY: number | null = null;
  let minX = 1;
  let maxX = 0;
  let confSum = 0;
  let confCount = 0;
  let idCounter = 0;
  const nextId = (prefix: string) => `${prefix}_${++idCounter}`;

  const padLine = (bbox: { x0: number; y0: number; x1: number; y1: number }): NormalizedRect => {
    const h = Math.max(12, bbox.y1 - bbox.y0);
    const padY = h * 0.22;
    const x = clamp01(bbox.x0 / imgW - 0.025);
    const right = clamp01(bbox.x1 / imgW + 0.025);
    const y = clamp01((bbox.y0 - padY) / imgH);
    const bottom = clamp01((bbox.y1 + padY) / imgH);
    return { x, y, w: Math.max(0.08, right - x), h: Math.max(0.02, bottom - y) };
  };

  for (const line of lines) {
    const text = String(line.text || '').trim();
    const bbox = line.bbox;
    if (!text || !bbox) continue;

    if (typeof line.confidence === 'number') {
      confSum += line.confidence;
      confCount += 1;
    }

    const lx0 = clamp01(bbox.x0 / imgW);
    const lx1 = clamp01(bbox.x1 / imgW);
    if (text.length >= 6 && lx1 - lx0 > 0.15) {
      minX = Math.min(minX, lx0);
      maxX = Math.max(maxX, lx1);
    }

    if (headerTopY === null && COSTCO_HEADER_RE.test(text)) {
      headerTopY = clamp01(bbox.y0 / imgH - 0.02);
    }

    // Track TOTAL first — everything below TOTAL will be covered by one full-width curtain
    if (totalBottomY === null && TOTAL_RE.test(text)) {
      totalBottomY = clamp01(bbox.y1 / imgH + 0.008);
      continue;
    }

    // Skip per-line boxes already covered below TOTAL
    if (totalBottomY !== null && bbox.y0 / imgH >= totalBottomY - 0.01) {
      continue;
    }

    if (MEMBER_RE.test(text)) {
      memberFound = true;
      overlays.push({
        id: nextId('member'),
        kind: 'auto_member',
        label: 'Member #',
        rect: padLine(bbox),
      });
      continue;
    }

    if (DOB_RE.test(text)) {
      overlays.push({
        id: nextId('dob'),
        kind: 'auto_dob',
        label: 'DOB / ID',
        rect: padLine(bbox),
      });
      continue;
    }

    if (PHONE_RE.test(text) || (isLikelyPiiLine(text) && !/\bTOTAL\b/i.test(text))) {
      overlays.push({
        id: nextId('pii'),
        kind: 'auto_phone',
        label: PHONE_RE.test(text) ? 'Phone #' : 'Private line',
        rect: padLine(bbox),
      });
    }
  }

  const cropX = maxX > minX + 0.2 ? clamp01(minX - 0.04) : 0.02;
  const cropRight = maxX > minX + 0.2 ? clamp01(maxX + 0.04) : 0.98;
  const cropTop = headerTopY !== null ? headerTopY : 0.04;
  const totalFound = totalBottomY !== null;

  // Always place a draggable bottom curtain: exact below TOTAL when found, or safe ~80% fallback
  const curtainY = totalFound ? totalBottomY! : 0.8;
  overlays.push({
    id: nextId('total_curtain'),
    kind: 'auto_total_curtain',
    label: totalFound ? 'Below TOTAL (hidden)' : 'Bottom area (adjust above payment info)',
    rect: {
      x: 0,
      y: clamp01(curtainY),
      w: 1,
      h: clamp01(1 - curtainY),
    },
  });

  // Extract warehouse #, purchase date (even if below TOTAL), and items locally BEFORE redacting pixels
  const draft = rawText.trim() ? parsePastedReceiptText(rawText) : null;
  const ocrConfidence = confCount > 0 ? Math.round(confSum / confCount) : 0;

  return {
    overlays,
    suggestedCrop: {
      x: cropX,
      y: cropTop,
      w: Math.max(0.25, cropRight - cropX),
      h: Math.max(0.25, clamp01(Math.min(0.98, curtainY + 0.015) - cropTop)),
    },
    totalFound,
    memberFound,
    ocrDraft: draft && draft.items.length > 0 ? draft : null,
    ocrConfidence,
  };
}

/**
 * Lazy-loads tesseract.js WASM ONLY when a photo is selected, runs OCR locally in memory,
 * and immediately terminates the worker + zeroes canvas memory (safe for iOS Safari).
 */
export async function runOnDeviceReceiptOcr(
  img: HTMLImageElement,
  onProgress?: (pct: number) => void
): Promise<AutoRedactResult> {
  const prep = makeOcrCanvas(img);
  if (!prep) {
    throw new Error('CANVAS_UNAVAILABLE');
  }
  interface OcrWorker {
    recognize: (c: HTMLCanvasElement) => Promise<{ data: { text?: string; lines?: OcrLineLike[] } }>;
    terminate: () => Promise<unknown>;
  }
  const { canvas, width, height } = prep;
  let activeWorker: OcrWorker | null = null;

  try {
    const tesseract = await import('tesseract.js');
    const created = (await tesseract.createWorker('eng', 1, {
      logger: (msg: { status?: string; progress?: number }) => {
        if (onProgress && msg.status === 'recognizing text' && typeof msg.progress === 'number') {
          onProgress(Math.round(msg.progress * 100));
        }
      },
    })) as unknown as OcrWorker;
    activeWorker = created;

    const { data } = await created.recognize(canvas);
    const rawText = String(data?.text || '');
    const lines = Array.isArray(data?.lines) ? data.lines : [];
    return buildAutoRedactionFromLines(lines, width, height, rawText);
  } finally {
    const toClose = activeWorker;
    if (toClose) {
      await toClose.terminate().catch(() => null);
    }
    canvas.width = 0;
    canvas.height = 0;
  }
}
