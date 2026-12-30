import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Eraser, RotateCcw, ShieldAlert, Sparkles, Undo2, X } from 'lucide-react';
import type { ParsedReceiptDraft } from '@core/types';
import {
  startOnDeviceReceiptOcr,
  type AutoRedactResult,
  type NormalizedRect,
  type OcrJobHandle,
  type RedactionOverlay,
} from '../lib/receiptOcr';

interface ReceiptCropperProps {
  file: File;
  busy?: boolean;
  processorName?: string;
  trainingNotice?: string;
  aiScanReady?: boolean;
  onCancel: () => void;
  onUseLocalDraft: (draft: ParsedReceiptDraft) => void;
  onConfirmImageUpload: (redactedJpegDataUrl: string) => void;
}

type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

type DragMode =
  | { kind: 'crop_handle'; handle: HandleId; startPt: { x: number; y: number }; startCrop: NormalizedRect }
  | { kind: 'curtain_top'; overlayId: string }
  | { kind: 'manual_mask'; startPt: { x: number; y: number }; curPt: { x: number; y: number } };

// Width-based scaling keeps tall 1:5 thermal Costco receipts legible for OCR
const MAX_OUT_WIDTH = 1200;
const MAX_OUT_HEIGHT = 4096;
const MIN_CROP_SIZE = 0.14;
const MIN_MASK_NORM = 0.015;

const DEFAULT_CROP: NormalizedRect = { x: 0.03, y: 0.04, w: 0.94, h: 0.88 };
const FALLBACK_CURTAIN_OVERLAY: RedactionOverlay = {
  id: 'default_curtain',
  kind: 'auto_total_curtain',
  label: 'Below TOTAL (drag top bar)',
  rect: { x: 0, y: 0.8, w: 1, h: 0.2 },
};

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function applyCropHandle(start: NormalizedRect, handle: HandleId, dx: number, dy: number): NormalizedRect {
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;

  if (handle.includes('w')) left = Math.min(right - MIN_CROP_SIZE, Math.max(0, start.x + dx));
  if (handle.includes('e')) right = Math.max(left + MIN_CROP_SIZE, Math.min(1, start.x + start.w + dx));
  if (handle.includes('n')) top = Math.min(bottom - MIN_CROP_SIZE, Math.max(0, start.y + dy));
  if (handle.includes('s')) bottom = Math.max(top + MIN_CROP_SIZE, Math.min(1, start.y + start.h + dy));

  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * Crop-first Receipt Editor with self-hosted on-device OCR auto-redaction:
 * - Always-on 8-handle crop frame (no mode toggle needed; >=44x44px hit targets)
 * - Auto-places Member #, DOB/ID, Phone #, and a full-width "Below TOTAL" curtain
 * - Dragging inside the crop frame draws extra manual blackout boxes anytime
 * - Re-encodes to a fresh JPEG canvas (strips EXIF + permanently destroys masked pixels)
 */
export const ReceiptCropper: React.FC<ReceiptCropperProps> = ({
  file,
  busy = false,
  processorName = 'configured AI receipt parser',
  trainingNotice = 'Cover or crop out private details before uploading.',
  aiScanReady = false,
  onCancel,
  onUseLocalDraft,
  onConfirmImageUpload,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const ocrJobRef = useRef<OcrJobHandle | null>(null);
  const manualSeqRef = useRef(0);

  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [ocrState, setOcrState] = useState<'idle' | 'running' | 'done' | 'error'>('idle');
  const [ocrPct, setOcrPct] = useState(0);
  const [ocrResult, setOcrResult] = useState<AutoRedactResult | null>(null);
  const [removedAutoCount, setRemovedAutoCount] = useState(0);

  const [crop, setCrop] = useState<NormalizedRect>(DEFAULT_CROP);
  const [overlays, setOverlays] = useState<RedactionOverlay[]>([FALLBACK_CURTAIN_OVERLAY]);
  const [drag, setDrag] = useState<DragMode | null>(null);
  const [confirmedSafe, setConfirmedSafe] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setImgUrl(url);
    return () => {
      ocrJobRef.current?.abort();
      ocrJobRef.current = null;
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const handleImageLoad = async (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    imgRef.current = img;
    setLoaded(true);
    setError(null);

    // Automatically run self-hosted on-device OCR for auto-redaction + free local preview
    setOcrState('running');
    setOcrPct(0);
    ocrJobRef.current?.abort();
    const job = startOnDeviceReceiptOcr(img, (pct) => {
      setOcrPct(pct);
    });
    ocrJobRef.current = job;
    try {
      const res = await job.promise;
      if (ocrJobRef.current !== job) return;
      ocrJobRef.current = null;
      setOcrResult(res);
      setOverlays(res.overlays);
      setRemovedAutoCount(0);
      setCrop(res.suggestedCrop);
      setOcrState('done');
    } catch (err) {
      if (ocrJobRef.current !== job) return;
      ocrJobRef.current = null;
      if (err instanceof Error && err.message === 'OCR_ABORTED') return;
      setOcrState('error');
    }
  };

  const getNormPt = (e: React.PointerEvent): { x: number; y: number } => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: clamp01((e.clientX - rect.left) / rect.width),
      y: clamp01((e.clientY - rect.top) / rect.height),
    };
  };

  const startDrag = (e: React.PointerEvent, mode: DragMode) => {
    if (activePointerIdRef.current !== null) return; // palm / secondary touch guard
    e.stopPropagation();
    activePointerIdRef.current = e.pointerId;
    try {
      stageRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // Safe fallback for synthetic WebKit pointer events
    }
    setDrag(mode);
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!loaded || activePointerIdRef.current !== null) return;
    const pt = getNormPt(e);
    startDrag(e, { kind: 'manual_mask', startPt: pt, curPt: pt });
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId || !drag) return;
    const pt = getNormPt(e);
    if (drag.kind === 'crop_handle') {
      const dx = pt.x - drag.startPt.x;
      const dy = pt.y - drag.startPt.y;
      setCrop(applyCropHandle(drag.startCrop, drag.handle, dx, dy));
    } else if (drag.kind === 'curtain_top') {
      const clampedY = Math.min(0.96, Math.max(0.08, pt.y));
      setOverlays((prev) =>
        prev.map((ov) =>
          ov.id === drag.overlayId
            ? { ...ov, rect: { x: 0, y: clampedY, w: 1, h: clamp01(1 - clampedY) } }
            : ov
        )
      );
    } else if (drag.kind === 'manual_mask') {
      setDrag({ ...drag, curPt: pt });
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    if (drag?.kind === 'manual_mask') {
      const x = Math.min(drag.startPt.x, drag.curPt.x);
      const y = Math.min(drag.startPt.y, drag.curPt.y);
      const w = Math.abs(drag.curPt.x - drag.startPt.x);
      const h = Math.abs(drag.curPt.y - drag.startPt.y);
      if (w >= MIN_MASK_NORM && h >= MIN_MASK_NORM) {
        manualSeqRef.current += 1;
        setOverlays((prev) => [
          ...prev,
          { id: `manual_${manualSeqRef.current}`, kind: 'manual', label: 'Blackout', rect: { x, y, w, h } },
        ]);
      }
    }
    setDrag(null);
  };

  const handleStagePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    setDrag(null);
  };

  const removeOverlay = (id: string) => {
    setOverlays((prev) => {
      const target = prev.find((o) => o.id === id);
      if (target && target.kind !== 'manual') {
        setRemovedAutoCount((c) => c + 1);
      }
      return prev.filter((o) => o.id !== id);
    });
  };

  const undoManual = () => {
    const idx = [...overlays].map((o) => o.kind).lastIndexOf('manual');
    if (idx === -1) return;
    setOverlays((prev) => prev.filter((_, i) => i !== idx));
  };

  const resetAll = () => {
    if (ocrResult) {
      setOverlays(ocrResult.overlays);
      setRemovedAutoCount(0);
      setCrop(ocrResult.suggestedCrop);
    } else {
      setOverlays([FALLBACK_CURTAIN_OVERLAY]);
      setCrop(DEFAULT_CROP);
    }
    setError(null);
  };

  const manualCount = overlays.filter((o) => o.kind === 'manual').length;
  const activeCurtain = overlays.find((o) => o.kind === 'auto_total_curtain');
  const autoCurtain = ocrResult?.overlays.find((o) => o.kind === 'auto_total_curtain');
  const curtainLowered =
    Boolean(activeCurtain && autoCurtain && activeCurtain.rect.y > autoCurtain.rect.y + 0.015);
  const needsConfirmCheckbox =
    !ocrResult?.totalFound ||
    !ocrResult?.memberFound ||
    !activeCurtain ||
    removedAutoCount > 0 ||
    curtainLowered ||
    overlays.length === 0;

  const exportRedactedJpeg = () => {
    if (busy) return;
    const img = imgRef.current;
    if (!img) return;
    if (needsConfirmCheckbox && !confirmedSafe) {
      setError('Check the privacy confirmation box below before sending this cropped image.');
      return;
    }
    setError(null);

    const sx = Math.floor(crop.x * img.naturalWidth);
    const sy = Math.floor(crop.y * img.naturalHeight);
    const sw = Math.max(1, Math.ceil(crop.w * img.naturalWidth));
    const sh = Math.max(1, Math.ceil(crop.h * img.naturalHeight));

    const outScale = Math.min(1, MAX_OUT_WIDTH / sw, MAX_OUT_HEIGHT / sh);
    const ow = Math.max(1, Math.round(sw * outScale));
    const oh = Math.max(1, Math.round(sh * outScale));

    const out = document.createElement('canvas');
    out.width = ow;
    out.height = oh;
    const ctx = out.getContext('2d');
    if (!ctx) {
      setError('Image export is unavailable on this browser.');
      return;
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, ow, oh);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, ow, oh);

    // Exact outward-rounded opaque blackout edges prevent 1px rounding leaks
    ctx.fillStyle = '#000000';
    for (const ov of overlays) {
      const m = ov.rect;
      const mx = Math.floor(((m.x * img.naturalWidth - sx) / sw) * ow);
      const my = Math.floor(((m.y * img.naturalHeight - sy) / sh) * oh);
      const mr = Math.ceil((((m.x + m.w) * img.naturalWidth - sx) / sw) * ow);
      const mb = Math.ceil((((m.y + m.h) * img.naturalHeight - sy) / sh) * oh);
      ctx.fillRect(mx, my, Math.max(0, mr - mx), Math.max(0, mb - my));
    }

    const dataUrl = out.toDataURL('image/jpeg', 0.85);
    out.width = 0;
    out.height = 0;

    if (!dataUrl || dataUrl === 'data:,') {
      setError('Browser ran out of memory exporting this photo. Try cropping tighter or using Paste mode.');
      return;
    }
    if (dataUrl.length > 5_900_000) {
      setError('Cropped image is too large (>4.4 MB). Drag the crop handles tighter around the items.');
      return;
    }
    onConfirmImageUpload(dataUrl);
  };

  const handles: { id: HandleId; style: React.CSSProperties; cursor: string }[] = [
    { id: 'nw', style: { left: 0, top: 0 }, cursor: 'nwse-resize' },
    { id: 'n', style: { left: '50%', top: 0 }, cursor: 'ns-resize' },
    { id: 'ne', style: { left: '100%', top: 0 }, cursor: 'nesw-resize' },
    { id: 'e', style: { left: '100%', top: '50%' }, cursor: 'ew-resize' },
    { id: 'se', style: { left: '100%', top: '100%' }, cursor: 'nwse-resize' },
    { id: 's', style: { left: '50%', top: '100%' }, cursor: 'ns-resize' },
    { id: 'sw', style: { left: 0, top: '100%' }, cursor: 'nesw-resize' },
    { id: 'w', style: { left: 0, top: '50%' }, cursor: 'ew-resize' },
  ];

  const liveManualRect =
    drag?.kind === 'manual_mask'
      ? {
          x: Math.min(drag.startPt.x, drag.curPt.x),
          y: Math.min(drag.startPt.y, drag.curPt.y),
          w: Math.abs(drag.curPt.x - drag.startPt.x),
          h: Math.abs(drag.curPt.y - drag.startPt.y),
        }
      : null;

  return (
    <div className="space-y-3">
      {/* Status banner */}
      {ocrState === 'running' ? (
        <div className="rounded-xl border border-sky-200 bg-sky-50 p-3 text-xs text-sky-950 flex items-center justify-between gap-2">
          <div className="space-y-0.5">
            <p className="font-semibold text-sm">Finding Member # &amp; TOTAL on your device…</p>
            <p>Nothing uploaded ({ocrPct}%). You can also drag crop handles anytime.</p>
          </div>
          <button
            type="button"
            onClick={() => {
              ocrJobRef.current?.abort();
              ocrJobRef.current = null;
              setOcrState('done');
            }}
            className="min-h-[44px] px-3 rounded-lg border border-sky-300 bg-white font-semibold shrink-0"
          >
            Skip
          </button>
        </div>
      ) : ocrState === 'done' && ocrResult?.totalFound ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-950 flex gap-2.5">
          <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-semibold text-sm">
              {ocrResult.memberFound
                ? 'Auto-hidden: Member # + below TOTAL'
                : 'Auto-hidden: below TOTAL (check Member # above)'}
            </p>
            <p>
              {ocrResult.deskewAngleDeg ? `Straightened ${Math.abs(ocrResult.deskewAngleDeg)}° for scan. ` : ''}
              Drag the green corners to crop, drag the bottom bar to adjust, or drag inside to black out anything else.
            </p>
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 flex gap-2.5">
          <ShieldAlert className="w-5 h-5 shrink-0 text-amber-700 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-semibold text-sm">Double-check the redaction boxes</p>
            <p>
              {ocrState === 'error'
                ? 'On-device scan could not run on this photo. '
                : 'We could not confidently locate TOTAL. '}
              Drag the green corners to crop, pull the bottom bar right below <strong>TOTAL</strong>, and drag over your Member #.
            </p>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {/* Quick toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-slate-600 flex items-center gap-1.5">
          <Eraser className="w-3.5 h-3.5" />
          Drag inside photo to add blackout
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={undoManual}
            disabled={manualCount === 0}
            className="min-h-[44px] flex items-center gap-1 px-3 rounded-lg text-xs font-medium bg-white border border-slate-300 text-slate-700 disabled:opacity-40"
          >
            <Undo2 className="w-4 h-4" />
            Undo
          </button>
          <button
            type="button"
            onClick={resetAll}
            className="min-h-[44px] flex items-center gap-1 px-3 rounded-lg text-xs font-medium bg-white border border-slate-300 text-slate-700"
          >
            <RotateCcw className="w-4 h-4" />
            Reset
          </button>
        </div>
      </div>

      {/* Unified crop + redaction stage */}
      <div className="rounded-xl overflow-hidden border border-slate-300 bg-slate-900 flex justify-center p-1">
        {imgUrl ? (
          <div
            ref={stageRef}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
            onPointerCancel={handleStagePointerCancel}
            className="relative inline-block max-w-full touch-none select-none cursor-crosshair"
          >
            <img
              src={imgUrl}
              alt="Receipt preview"
              draggable={false}
              onLoad={handleImageLoad}
              onError={() =>
                setError(
                  'Could not open that photo. On iPhone, pick JPEG/PNG (or Settings → Camera → Formats → Most Compatible).'
                )
              }
              className="block max-h-[60vh] w-auto max-w-full pointer-events-none"
            />

            {loaded && (
              <>
                {/* Shaded excluded crop regions */}
                <div className="absolute inset-x-0 top-0 bg-slate-950/60 pointer-events-none" style={{ height: `${crop.y * 100}%` }} />
                <div
                  className="absolute inset-x-0 bottom-0 bg-slate-950/60 pointer-events-none"
                  style={{ height: `${(1 - crop.y - crop.h) * 100}%` }}
                />
                <div
                  className="absolute left-0 bg-slate-950/60 pointer-events-none"
                  style={{ top: `${crop.y * 100}%`, height: `${crop.h * 100}%`, width: `${crop.x * 100}%` }}
                />
                <div
                  className="absolute right-0 bg-slate-950/60 pointer-events-none"
                  style={{
                    top: `${crop.y * 100}%`,
                    height: `${crop.h * 100}%`,
                    width: `${(1 - crop.x - crop.w) * 100}%`,
                  }}
                />

                {/* Tagged auto/manual redaction overlays */}
                {overlays.map((ov) => {
                  const isCurtain = ov.kind === 'auto_total_curtain';
                  return (
                    <div
                      key={ov.id}
                      style={{
                        left: `${ov.rect.x * 100}%`,
                        top: `${ov.rect.y * 100}%`,
                        width: `${ov.rect.w * 100}%`,
                        height: `${ov.rect.h * 100}%`,
                      }}
                      className={`absolute bg-slate-950/95 border ${
                        isCurtain ? 'border-t-4 border-t-amber-400 border-slate-800' : 'border-amber-400/80'
                      }`}
                    >
                      {isCurtain ? (
                        <div
                          onPointerDown={(e) => startDrag(e, { kind: 'curtain_top', overlayId: ov.id })}
                          className="absolute -top-5 inset-x-0 h-[44px] flex items-center justify-center cursor-ns-resize"
                        >
                          <span className="rounded-full bg-amber-400 text-slate-950 text-[10px] font-bold px-2.5 py-0.5 shadow-sm whitespace-nowrap">
                            ↕ {ov.label}
                          </span>
                        </div>
                      ) : (
                        <div className="absolute -top-5 left-0 flex items-center gap-1">
                          <span className="rounded bg-amber-400 text-slate-950 text-[10px] font-bold px-1.5 py-0.5 whitespace-nowrap">
                            {ov.label}
                          </span>
                          <button
                            type="button"
                            aria-label={`Remove ${ov.label}`}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              removeOverlay(ov.id);
                            }}
                            className="w-6 h-6 rounded-full bg-white text-slate-900 shadow flex items-center justify-center"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Live manual blackout preview */}
                {liveManualRect && (
                  <div
                    style={{
                      left: `${liveManualRect.x * 100}%`,
                      top: `${liveManualRect.y * 100}%`,
                      width: `${liveManualRect.w * 100}%`,
                      height: `${liveManualRect.h * 100}%`,
                    }}
                    className="absolute bg-slate-950/85 border-2 border-amber-400 pointer-events-none"
                  />
                )}

                {/* Always-on green crop frame with 8 >=44px drag handles */}
                <div
                  style={{
                    left: `${crop.x * 100}%`,
                    top: `${crop.y * 100}%`,
                    width: `${crop.w * 100}%`,
                    height: `${crop.h * 100}%`,
                  }}
                  className="absolute border-2 border-emerald-400 pointer-events-none"
                >
                  {handles.map((h) => (
                    <div
                      key={h.id}
                      onPointerDown={(e) => {
                        const pt = getNormPt(e);
                        startDrag(e, { kind: 'crop_handle', handle: h.id, startPt: pt, startCrop: crop });
                      }}
                      style={{ ...h.style, cursor: h.cursor }}
                      className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 w-[44px] h-[44px] flex items-center justify-center"
                    >
                      <span className="w-3.5 h-3.5 rounded-full bg-emerald-400 border-2 border-slate-950 shadow" />
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="py-16 text-slate-300 text-sm">Loading photo…</div>
        )}
      </div>

      {/* On-device preview ready banner */}
      {ocrState === 'done' && ocrResult?.ocrDraft && (
        <div className="rounded-xl border border-emerald-200 bg-white p-3 flex items-center justify-between gap-2 text-xs">
          <div>
            <p className="font-semibold text-slate-900">
              Read {ocrResult.ocrDraft.items.length} item{ocrResult.ocrDraft.items.length === 1 ? '' : 's'} on your device
            </p>
            <p className="text-slate-500">
              {ocrResult.ocrDraft.warehouseId ? `Warehouse #${ocrResult.ocrDraft.warehouseId} · ` : ''}
              No photo uploaded. Review &amp; fix any typos next.
            </p>
          </div>
        </div>
      )}

      {needsConfirmCheckbox && (
        <label className="flex items-start gap-2.5 rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-700 cursor-pointer min-h-[44px]">
          <input
            type="checkbox"
            checked={confirmedSafe}
            onChange={(e) => {
              setConfirmedSafe(e.target.checked);
              if (e.target.checked) setError(null);
            }}
            className="mt-0.5 rounded border-slate-300 w-4 h-4 shrink-0"
          />
          <span>
            I checked that Member #, card digits, DOB, and barcode are cropped out or blacked out before sending to {processorName}.
          </span>
        </label>
      )}

      {/* Action buttons */}
      <div className="space-y-2">
        {ocrResult?.ocrDraft ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onUseLocalDraft(ocrResult.ocrDraft!)}
            className="w-full min-h-[48px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm disabled:opacity-50"
          >
            Preview {ocrResult.ocrDraft.items.length} item{ocrResult.ocrDraft.items.length === 1 ? '' : 's'} (free, no upload)
          </button>
        ) : null}

        <div className="flex gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (manualCount > 0 && !window.confirm('Discard this photo and your edits?')) return;
              onCancel();
            }}
            className="flex-1 min-h-[46px] px-3 rounded-xl border border-slate-300 bg-white font-medium text-sm text-slate-700 disabled:opacity-50"
          >
            Different photo
          </button>
          <button
            type="button"
            onClick={exportRedactedJpeg}
            disabled={!loaded || busy || ocrState === 'running'}
            className={`flex-1 min-h-[46px] px-3 rounded-xl font-semibold text-sm inline-flex items-center justify-center gap-1.5 disabled:opacity-50 ${
              ocrResult?.ocrDraft
                ? 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                : 'bg-emerald-600 hover:bg-emerald-700 text-white'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            {busy ? 'Scanning…' : aiScanReady ? 'AI scan redacted' : 'Scan redacted photo'}
          </button>
        </div>

        <p className="text-[11px] text-slate-500 text-center">
          On-device reading keeps your photo in your browser (uses self-hosted scanning files cached locally — no third-party CDNs). Optional AI scan sends only the cropped &amp; blacked-out image to {processorName}. {trainingNotice}
        </p>
      </div>
    </div>
  );
};
