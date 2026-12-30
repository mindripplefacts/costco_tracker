import type { ParsedReceiptDraft } from '@core/types';
import { isFuzzyMemberLine, isLikelyPiiLine } from '@core/pii';
import { normalizeOcrLineForParsing, parseOcrReceiptText } from '@core/paste';

export interface NormalizedRect {
  x: number; // 0..1 relative to ORIGINAL unrotated image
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
  deskewAngleDeg?: number;
}

export interface TransformMeta {
  origW: number;
  origH: number;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  outW: number;
  outH: number;
  scale: number;
  angleDeg: number; // rotation applied to crop to make text horizontal
}

const MAX_OCR_WIDTH = 1400;
const MAX_OCR_HEIGHT = 4096;
const TOTAL_RE = /^\**\s*(?:TOTAL(?!\s+(?:NUMBER\s+OF|ITEMS\s+SOLD)\b)|AMOUNT\s+DUE)\b/i;
const PAYMENT_MARKER_RE = /\b(?:VISA|MASTERCARD|AMEX|DISCOVER|DEBIT\s+TEND|CREDIT\s+TEND|AID:|APPROVAL|APPR|SEQ#|APP#)\b/i;
const DOB_RE = /\b(?:DOB|DATE\s+OF\s+BIRTH|TE\s+OF\s+BIRTH|KEYED)\b/i;
const PHONE_RE = /(?:\+1[-.\s]?)?\(\d{3}\)[-.\s]?\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/;
const COSTCO_HEADER_RE = /\b(?:COSTCO|WHOLESALE)\b/i;
const ITEM_LINE_HINT_RE = /^(?:[E*]\s*)?\d{5,7}\s+[A-Za-z*]{2,}/;

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/**
 * Finds the bright neutral thermal receipt paper inside the photo (removes dark table/bedspread/hand border).
 */
function detectPaperBox(data: Uint8ClampedArray, width: number, height: number) {
  const colScore = new Uint32Array(width);
  const rowScore = new Uint32Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      if (maxC > 130 && maxC - minC < 48) {
        colScore[x]++;
        rowScore[y]++;
      }
    }
  }
  const colThresh = height * 0.08;
  const rowThresh = width * 0.08;
  let x1 = 0;
  let x2 = width - 1;
  let y1 = 0;
  let y2 = height - 1;
  while (x1 < width && colScore[x1] < colThresh) x1++;
  while (x2 > x1 && colScore[x2] < colThresh) x2--;
  while (y1 < height && rowScore[y1] < rowThresh) y1++;
  while (y2 > y1 && rowScore[y2] < rowThresh) y2--;

  // Fallback to full image if detection collapsed
  if (x2 - x1 < width * 0.25 || y2 - y1 < height * 0.25) {
    return { cropX: 0, cropY: 0, cropW: width, cropH: height };
  }
  x1 = Math.max(0, x1 - 10);
  x2 = Math.min(width - 1, x2 + 10);
  y1 = Math.max(0, y1 - 10);
  y2 = Math.min(height - 1, y2 + 10);
  return { cropX: x1, cropY: y1, cropW: x2 - x1 + 1, cropH: y2 - y1 + 1 };
}

/**
 * Estimates receipt tilt (-12° to +12°) using dark-text projection variance on local paper pixels.
 * Runs in ~15ms on a downsampled buffer.
 */
function estimateDeskewAngle(
  srcData: Uint8ClampedArray,
  srcW: number,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number
): number {
  const ds = Math.min(1, 320 / Math.max(1, cropW));
  const sw = Math.max(40, Math.round(cropW * ds));
  const sh = Math.max(40, Math.round(cropH * ds));
  const gray = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const sy = Math.min(cropY + cropH - 1, cropY + Math.round(y / ds));
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(cropX + cropW - 1, cropX + Math.round(x / ds));
      const i = (sy * srcW + sx) * 4;
      const r = srcData[i];
      const g = srcData[i + 1];
      const b = srcData[i + 2];
      // Ignore reddish pen ink when finding horizontal text baselines
      gray[y * sw + x] = (r - Math.min(g, b) > 35 ? r : r * 0.4 + g * 0.4 + b * 0.2) | 0;
    }
  }

  // Horizontal local-contrast mask isolates crisp printed text ink and ignores shadows/creases
  const dark = new Uint8Array(sw * sh);
  const winR = 10;
  for (let y = 0; y < sh; y++) {
    const rowOff = y * sw;
    for (let x = winR; x < sw - winR; x++) {
      let sum = 0;
      for (let k = -winR; k <= winR; k++) sum += gray[rowOff + x + k];
      dark[rowOff + x] = gray[rowOff + x] < sum / (2 * winR + 1) - 18 ? 1 : 0;
    }
  }

  // Focus strictly on middle text body (ignores top bar, logo, and hand/table edges)
  const yStart = Math.floor(sh * 0.25);
  const yEnd = Math.ceil(sh * 0.85);
  const xStart = Math.floor(sw * 0.12);
  const xEnd = Math.ceil(sw * 0.88);

  let bestAngle = 0;
  let bestScore = -1;
  const cx = sw / 2;
  const cy = sh / 2;
  const hist = new Uint32Array(sh);

  for (let deg = -15; deg <= 15; deg += 1) {
    hist.fill(0);
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    for (let y = yStart; y < yEnd; y++) {
      const dy = y - cy;
      for (let x = xStart; x < xEnd; x++) {
        if (!dark[y * sw + x]) continue;
        const ry = Math.round((x - cx) * sin + dy * cos + cy);
        if (ry >= 0 && ry < sh) hist[ry]++;
      }
    }
    let sumSq = 0;
    for (let i = 0; i < sh; i++) {
      sumSq += hist[i] * hist[i];
    }
    if (sumSq > bestScore) {
      bestScore = sumSq;
      bestAngle = deg;
    }
  }
  return bestAngle;
}

/**
 * Prepares an OCR-ready canvas: paper auto-crop, deskew, red-pen suppression,
 * integral-image shadow removal, and thermal-friendly upscaling.
 */
function makeOcrCanvas(img: HTMLImageElement): { canvas: HTMLCanvasElement; width: number; height: number; meta: TransformMeta } | null {
  const workScale = Math.min(1, 1000 / Math.max(1, img.naturalWidth));
  const workW = Math.max(1, Math.round(img.naturalWidth * workScale));
  const workH = Math.max(1, Math.round(img.naturalHeight * workScale));
  const workCanvas = document.createElement('canvas');
  workCanvas.width = workW;
  workCanvas.height = workH;
  const wctx = workCanvas.getContext('2d');
  if (!wctx) return null;
  wctx.drawImage(img, 0, 0, workW, workH);

  let srcPixels: Uint8ClampedArray;
  try {
    srcPixels = wctx.getImageData(0, 0, workW, workH).data;
  } catch {
    workCanvas.width = 0;
    workCanvas.height = 0;
    return null;
  }

  const paper = detectPaperBox(srcPixels, workW, workH);
  const angleDeg = estimateDeskewAngle(srcPixels, workW, paper.cropX, paper.cropY, paper.cropW, paper.cropH);

  // Upscale narrow cropped thermal receipts for sharper Tesseract dot-matrix recognition (capped safely)
  const targetScale = Math.min(
    2.4,
    MAX_OCR_WIDTH / Math.max(1, paper.cropW),
    MAX_OCR_HEIGHT / Math.max(1, paper.cropH)
  );
  const outW = Math.max(1, Math.round(paper.cropW * targetScale));
  const outH = Math.max(1, Math.round(paper.cropH * targetScale));

  const gray = new Uint8Array(outW * outH);
  const rad = (-angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = paper.cropW / 2;
  const cy = paper.cropH / 2;

  const lumAt = (px: number, py: number): number => {
    const i = (py * workW + px) * 4;
    const r = srcPixels[i];
    const g = srcPixels[i + 1];
    const b = srcPixels[i + 2];
    // Suppress red pen markings (red ink looks bright in red channel)
    return r - Math.min(g, b) > 35 ? r : r * 0.4 + g * 0.4 + b * 0.2;
  };

  for (let y = 0; y < outH; y++) {
    const dy = y / targetScale - cy;
    for (let x = 0; x < outW; x++) {
      const dx = x / targetScale - cx;
      const sx = dx * cos - dy * sin + cx + paper.cropX;
      const sy = dx * sin + dy * cos + cy + paper.cropY;
      if (sx < 0 || sy < 0 || sx >= workW - 1 || sy >= workH - 1) {
        gray[y * outW + x] = 255;
        continue;
      }
      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const top = lumAt(x0, y0) * (1 - fx) + lumAt(x0 + 1, y0) * fx;
      const bot = lumAt(x0, y0 + 1) * (1 - fx) + lumAt(x0 + 1, y0 + 1) * fx;
      gray[y * outW + x] = (top * (1 - fy) + bot * fy) | 0;
    }
  }

  workCanvas.width = 0;
  workCanvas.height = 0;

  // Smooth integral-image background division removes shadows/creases while preserving thin strokes
  const blockR = Math.max(18, Math.min(34, Math.round(outW / 32)));
  const stride = outW + 1;
  const integ = new Uint32Array(stride * (outH + 1));
  for (let y = 0; y < outH; y++) {
    let rowSum = 0;
    const ro = (y + 1) * stride;
    const po = y * stride;
    for (let x = 0; x < outW; x++) {
      rowSum += gray[y * outW + x];
      integ[ro + x + 1] = integ[po + x + 1] + rowSum;
    }
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const octx = outCanvas.getContext('2d');
  if (!octx) return null;
  const outImg = octx.createImageData(outW, outH);
  const od = outImg.data;

  for (let y = 0; y < outH; y++) {
    const y1 = Math.max(0, y - blockR);
    const y2 = Math.min(outH - 1, y + blockR);
    for (let x = 0; x < outW; x++) {
      const x1 = Math.max(0, x - blockR);
      const x2 = Math.min(outW - 1, x + blockR);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const mean =
        (integ[(y2 + 1) * stride + (x2 + 1)] -
          integ[y1 * stride + (x2 + 1)] -
          integ[(y2 + 1) * stride + x1] +
          integ[y1 * stride + x1]) /
        area;
      const div = Math.min(255, Math.max(0, Math.round((gray[y * outW + x] / Math.max(30, mean)) * 235)));
      const val = div > 210 ? 255 : div < 110 ? Math.max(0, Math.round(div * 0.6)) : div;
      const o = (y * outW + x) * 4;
      od[o] = val;
      od[o + 1] = val;
      od[o + 2] = val;
      od[o + 3] = 255;
    }
  }
  octx.putImageData(outImg, 0, 0);

  return {
    canvas: outCanvas,
    width: outW,
    height: outH,
    meta: {
      origW: workW,
      origH: workH,
      cropX: paper.cropX,
      cropY: paper.cropY,
      cropW: paper.cropW,
      cropH: paper.cropH,
      outW,
      outH,
      scale: targetScale,
      angleDeg,
    },
  };
}

/**
 * Maps an OCR-space rectangle back to normalized 0..1 coordinates in the ORIGINAL unrotated image.
 */
export function mapOcrBboxToOriginal(
  bbox: { x0: number; y0: number; x1: number; y1: number },
  imgW: number,
  imgH: number,
  meta?: TransformMeta
): NormalizedRect {
  if (!meta) {
    const h = Math.max(12, bbox.y1 - bbox.y0);
    const padY = h * 0.22;
    const x = clamp01(bbox.x0 / imgW - 0.025);
    const right = clamp01(bbox.x1 / imgW + 0.025);
    const y = clamp01((bbox.y0 - padY) / imgH);
    const bottom = clamp01((bbox.y1 + padY) / imgH);
    return { x, y, w: Math.max(0.08, right - x), h: Math.max(0.022, bottom - y) };
  }

  const rad = (-meta.angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = meta.cropW / 2;
  const cy = meta.cropH / 2;
  const h = Math.max(12, bbox.y1 - bbox.y0);
  const padY = h * 0.28;
  const corners = [
    [bbox.x0, bbox.y0 - padY],
    [bbox.x1, bbox.y0 - padY],
    [bbox.x0, bbox.y1 + padY],
    [bbox.x1, bbox.y1 + padY],
  ];

  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  for (const [ox, oy] of corners) {
    const dx = ox / meta.scale - cx;
    const dy = oy / meta.scale - cy;
    const wx = dx * cos - dy * sin + cx + meta.cropX;
    const wy = dx * sin + dy * cos + cy + meta.cropY;
    minX = Math.min(minX, clamp01(wx / meta.origW));
    maxX = Math.max(maxX, clamp01(wx / meta.origW));
    minY = Math.min(minY, clamp01(wy / meta.origH));
    maxY = Math.max(maxY, clamp01(wy / meta.origH));
  }
  const padX = 0.02;
  const x = clamp01(minX - padX);
  const right = clamp01(maxX + padX);
  return { x, y: minY, w: Math.max(0.1, right - x), h: Math.max(0.024, maxY - minY) };
}

interface OcrLineLike {
  text?: string;
  confidence?: number;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
}

/**
 * Computes aggressive auto-redaction boxes + OCR-tolerant sanitized draft from OCR lines.
 * Pure helper exported for deterministic unit testing.
 */
export function buildAutoRedactionFromLines(
  lines: OcrLineLike[],
  imgW: number,
  imgH: number,
  rawText: string,
  meta?: TransformMeta
): AutoRedactResult {
  const overlays: RedactionOverlay[] = [];
  let totalBottomY: number | null = null;
  let firstPaymentTopY: number | null = null;
  let firstItemIndex: number | null = null;
  let memberFound = false;
  let headerTopY: number | null = null;
  let minX = 1;
  let maxX = 0;
  let confSum = 0;
  let confCount = 0;
  let idCounter = 0;
  const nextId = (prefix: string) => `${prefix}_${++idCounter}`;

  const validLines = lines
    .map((l) => ({
      text: String(l.text || '').trim(),
      cleaned: normalizeOcrLineForParsing(String(l.text || '')),
      confidence: l.confidence,
      bbox: l.bbox,
    }))
    .filter((l) => l.text && l.bbox);

  for (let idx = 0; idx < validLines.length; idx++) {
    const line = validLines[idx];
    const bbox = line.bbox!;
    const mapped = mapOcrBboxToOriginal(bbox, imgW, imgH, meta);

    if (typeof line.confidence === 'number') {
      confSum += line.confidence;
      confCount += 1;
    }

    if (line.text.length >= 6 && mapped.w > 0.14) {
      minX = Math.min(minX, mapped.x);
      maxX = Math.max(maxX, mapped.x + mapped.w);
    }

    if (headerTopY === null && COSTCO_HEADER_RE.test(line.text)) {
      headerTopY = clamp01(mapped.y - 0.02);
    }

    if (firstPaymentTopY === null && PAYMENT_MARKER_RE.test(line.text)) {
      firstPaymentTopY = clamp01(mapped.y - 0.008);
    }

    // Track real TOTAL line (never "TOTAL NUMBER OF ITEMS SOLD")
    if (totalBottomY === null && (TOTAL_RE.test(line.text) || TOTAL_RE.test(line.cleaned))) {
      totalBottomY = clamp01(mapped.y + mapped.h + 0.006);
      continue;
    }

    // Skip per-line boxes already covered below TOTAL
    if (totalBottomY !== null && mapped.y >= totalBottomY - 0.01) {
      continue;
    }

    if (firstItemIndex === null && ITEM_LINE_HINT_RE.test(line.cleaned)) {
      firstItemIndex = idx;
    }

    if (isFuzzyMemberLine(line.text) || isFuzzyMemberLine(line.cleaned)) {
      memberFound = true;
      overlays.push({
        id: nextId('member'),
        kind: 'auto_member',
        label: 'Member #',
        rect: mapped,
      });
      continue;
    }

    if (DOB_RE.test(line.text)) {
      overlays.push({
        id: nextId('dob'),
        kind: 'auto_dob',
        label: 'DOB / ID',
        rect: mapped,
      });
      continue;
    }

    if (PHONE_RE.test(line.text) || (isLikelyPiiLine(line.text) && !TOTAL_RE.test(line.cleaned))) {
      overlays.push({
        id: nextId('pii'),
        kind: 'auto_phone',
        label: PHONE_RE.test(line.text) ? 'Phone #' : 'Private line',
        rect: mapped,
      });
    }
  }

  // Geometric safety net: Costco prints Member # right above the very first item line!
  // If fuzzy Member OCR missed it (tilt/red pen/creases), auto-blackout the line immediately above item #1.
  if (!memberFound && firstItemIndex !== null && firstItemIndex > 0) {
    const prevLine = validLines[firstItemIndex - 1];
    const prevRect = mapOcrBboxToOriginal(prevLine.bbox!, imgW, imgH, meta);
    memberFound = true;
    overlays.push({
      id: nextId('member_guard'),
      kind: 'auto_member',
      label: 'Member # (auto-guard)',
      rect: prevRect,
    });
  }

  // If a payment marker appeared ABOVE the detected TOTAL, TOTAL OCR likely misfired -> clamp safely above payment & warn
  const paymentBeforeTotal =
    totalBottomY !== null && firstPaymentTopY !== null && firstPaymentTopY < totalBottomY;
  const totalFound = totalBottomY !== null && !paymentBeforeTotal;
  const curtainY = paymentBeforeTotal
    ? firstPaymentTopY!
    : totalFound
      ? totalBottomY!
      : firstPaymentTopY !== null
        ? Math.min(0.8, firstPaymentTopY)
        : 0.8;

  const cropX = meta ? clamp01(meta.cropX / meta.origW - 0.01) : maxX > minX + 0.2 ? clamp01(minX - 0.04) : 0.02;
  const cropRight = meta
    ? clamp01((meta.cropX + meta.cropW) / meta.origW + 0.01)
    : maxX > minX + 0.2
      ? clamp01(maxX + 0.04)
      : 0.98;
  const cropTop = headerTopY !== null ? headerTopY : meta ? clamp01(meta.cropY / meta.origH) : 0.04;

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

  // Extract warehouse #, purchase date (even if below TOTAL), and items locally using OCR-tolerant parser
  const draft = rawText.trim() ? parseOcrReceiptText(rawText) : null;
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
    ...(meta ? { deskewAngleDeg: meta.angleDeg } : {}),
  };
}

export interface OcrJobHandle {
  promise: Promise<AutoRedactResult>;
  abort: () => void;
}

export function extractOcrLines(data: unknown): OcrLineLike[] {
  if (!data || typeof data !== 'object') return [];
  const d = data as {
    lines?: unknown;
    blocks?: Array<{ paragraphs?: Array<{ lines?: OcrLineLike[] }> }> | null;
  };
  if (Array.isArray(d.lines) && d.lines.length > 0) {
    return d.lines as OcrLineLike[];
  }
  const out: OcrLineLike[] = [];
  if (Array.isArray(d.blocks)) {
    for (const block of d.blocks) {
      if (!Array.isArray(block?.paragraphs)) continue;
      for (const para of block.paragraphs) {
        if (!Array.isArray(para?.lines)) continue;
        for (const line of para.lines) {
          out.push(line);
        }
      }
    }
  }
  return out;
}

/**
 * Lazy-loads self-hosted tesseract.js WASM from same-origin /ocr/ (zero external CDN requests),
 * runs paper-crop + auto-deskew + red-pen suppression + shadow removal + PSM 6,
 * supports immediate abort/worker termination on Skip or unmount, and zeroes canvas memory.
 */
export function startOnDeviceReceiptOcr(
  img: HTMLImageElement,
  onProgress?: (pct: number) => void
): OcrJobHandle {
  interface OcrWorker {
    setParameters: (params: Record<string, string>) => Promise<unknown>;
    recognize: (
      c: HTMLCanvasElement,
      opts?: Record<string, unknown>,
      output?: Record<string, boolean>
    ) => Promise<{ data: unknown }>;
    terminate: () => Promise<unknown>;
  }

  let aborted = false;
  let activeWorker: OcrWorker | null = null;
  let canvasRef: HTMLCanvasElement | null = null;

  const cleanup = () => {
    if (activeWorker) {
      const w = activeWorker;
      activeWorker = null;
      w.terminate().catch(() => null);
    }
    if (canvasRef) {
      canvasRef.width = 0;
      canvasRef.height = 0;
      canvasRef = null;
    }
  };

  const promise = (async (): Promise<AutoRedactResult> => {
    const prep = makeOcrCanvas(img);
    if (!prep) {
      throw new Error('CANVAS_UNAVAILABLE');
    }
    canvasRef = prep.canvas;
    const { canvas, width, height, meta } = prep;

    try {
      const tesseract = await import('tesseract.js');
      if (aborted) throw new Error('OCR_ABORTED');
      const created = (await tesseract.createWorker('eng', 1, {
        workerPath: '/ocr/worker.min.js',
        corePath: '/ocr',
        langPath: '/ocr',
        workerBlobURL: false,
        logger: (msg: { status?: string; progress?: number }) => {
          if (!aborted && onProgress && msg.status === 'recognizing text' && typeof msg.progress === 'number') {
            onProgress(Math.round(msg.progress * 100));
          }
        },
      })) as unknown as OcrWorker;

      if (aborted) {
        await created.terminate().catch(() => null);
        throw new Error('OCR_ABORTED');
      }
      activeWorker = created;
      await created.setParameters({ tessedit_pageseg_mode: '6' });

      // tesseract.js v7 omits blocks/lines unless output.blocks is explicitly requested
      const { data } = await created.recognize(canvas, {}, { text: true, blocks: true });
      if (aborted) throw new Error('OCR_ABORTED');
      const rawText = String((data as { text?: string } | null)?.text || '');
      const lines = extractOcrLines(data);
      return buildAutoRedactionFromLines(lines, width, height, rawText, meta);
    } finally {
      cleanup();
    }
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      cleanup();
    },
  };
}
