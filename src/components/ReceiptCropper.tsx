import React, { useEffect, useRef, useState } from 'react';
import { Crop, Eraser, RotateCcw, ShieldAlert, Undo2 } from 'lucide-react';

interface Rect {
  x: number; // normalized 0..1 relative to image
  y: number;
  w: number;
  h: number;
}

interface ReceiptCropperProps {
  file: File;
  busy?: boolean;
  processorName?: string;
  trainingNotice?: string;
  onCancel: () => void;
  onConfirm: (redactedJpegDataUrl: string) => void;
}

// Width-based scaling keeps tall 1:5 thermal Costco receipts legible for OCR
const MAX_OUT_WIDTH = 1200;
const MAX_OUT_HEIGHT = 4096;
const MAX_PREVIEW_WIDTH = 900;
const MIN_DRAG_PX = 6;

/**
 * v1 Guided Crop + Touch/Stylus Blackout Canvas (manual redaction only; auto-redaction planned).
 * - Renders base image onto an offscreen canvas once (no texture reallocation on drag)
 * - Locks activePointerId so iPad palm/multi-touch never corrupts a box
 * - Discards partial drag on pointercancel (safe on iOS Safari edge swipe / notification shade)
 * - Scales by width so tall Costco receipts stay readable
 * - Re-encodes to a fresh JPEG canvas (strips EXIF + destroys masked pixels)
 */
export const ReceiptCropper: React.FC<ReceiptCropperProps> = ({
  file,
  busy = false,
  processorName = 'configured AI receipt parser',
  trainingNotice = 'Cover or crop out private details before uploading.',
  onCancel,
  onConfirm,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const [loaded, setLoaded] = useState(false);
  const [tool, setTool] = useState<'mask' | 'crop'>('mask');
  const [crop, setCrop] = useState<Rect>({ x: 0.02, y: 0.08, w: 0.96, h: 0.84 });
  const [masks, setMasks] = useState<Rect[]>([]);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);
  const [confirmedNoMask, setConfirmedNoMask] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (!active) return;
      imgRef.current = img;

      // Pre-render downscaled base preview once for smooth 60fps drag overlays
      const scale = Math.min(1, MAX_PREVIEW_WIDTH / Math.max(1, img.naturalWidth));
      const base = document.createElement('canvas');
      base.width = Math.max(1, Math.round(img.naturalWidth * scale));
      base.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const bctx = base.getContext('2d');
      if (bctx) {
        bctx.drawImage(img, 0, 0, base.width, base.height);
      }
      baseCanvasRef.current = base;

      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = base.width;
        canvas.height = base.height;
      }
      setLoaded(true);
    };
    img.onerror = () => {
      if (!active) return;
      setError('Could not open that photo. On iPhone, choose JPEG/PNG (or Settings → Camera → Formats → Most Compatible).');
    };
    img.src = url;
    return () => {
      active = false;
      URL.revokeObjectURL(url);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      // Release WebKit canvas backing memory explicitly
      if (baseCanvasRef.current) {
        baseCanvasRef.current.width = 0;
        baseCanvasRef.current.height = 0;
      }
      if (canvasRef.current) {
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
    };
  }, [file]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const base = baseCanvasRef.current;
    if (!canvas || !base || !loaded) return;

    if (canvas.width !== base.width || canvas.height !== base.height) {
      canvas.width = base.width;
      canvas.height = base.height;
    }

    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const cw = canvas.width;
      const ch = canvas.height;

      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(base, 0, 0);

      // Shade excluded crop border
      ctx.fillStyle = 'rgba(15, 23, 42, 0.56)';
      const cx = crop.x * cw;
      const cy = crop.y * ch;
      const crw = crop.w * cw;
      const crh = crop.h * ch;
      ctx.fillRect(0, 0, cw, cy);
      ctx.fillRect(0, cy + crh, cw, ch - (cy + crh));
      ctx.fillRect(0, cy, cx, crh);
      ctx.fillRect(cx + crw, cy, cw - (cx + crw), crh);

      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 3;
      ctx.strokeRect(cx, cy, crw, crh);

      // Solid opaque blackout boxes
      ctx.fillStyle = '#020617';
      for (const m of masks) {
        ctx.fillRect(Math.floor(m.x * cw), Math.floor(m.y * ch), Math.ceil(m.w * cw), Math.ceil(m.h * ch));
      }

      if (dragStart && dragCurrent) {
        const rx = Math.min(dragStart.x, dragCurrent.x) * cw;
        const ry = Math.min(dragStart.y, dragCurrent.y) * ch;
        const rw = Math.abs(dragCurrent.x - dragStart.x) * cw;
        const rh = Math.abs(dragCurrent.y - dragStart.y) * ch;
        if (tool === 'mask') {
          ctx.fillStyle = 'rgba(2, 6, 23, 0.85)';
          ctx.fillRect(rx, ry, rw, rh);
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 2;
          ctx.strokeRect(rx, ry, rw, rh);
        } else {
          ctx.strokeStyle = '#34d399';
          ctx.lineWidth = 2.5;
          ctx.setLineDash([8, 6]);
          ctx.strokeRect(rx, ry, rw, rh);
          ctx.setLineDash([]);
        }
      }
    });
  }, [loaded, crop, masks, dragStart, dragCurrent, tool]);

  const getNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== null) return; // ignore secondary touch / palm
    activePointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Safe fallback for synthetic WebKit pointer events
    }
    const pt = getNormalizedPoint(e);
    setDragStart(pt);
    setDragCurrent(pt);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== e.pointerId || !dragStart) return;
    setDragCurrent(getNormalizedPoint(e));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    if (!dragStart || !dragCurrent) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }

    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect();
    const x = Math.min(dragStart.x, dragCurrent.x);
    const y = Math.min(dragStart.y, dragCurrent.y);
    const w = Math.abs(dragCurrent.x - dragStart.x);
    const h = Math.abs(dragCurrent.y - dragStart.y);

    const pxW = rect ? w * rect.width : 0;
    const pxH = rect ? h * rect.height : 0;

    if (pxW >= MIN_DRAG_PX && pxH >= MIN_DRAG_PX) {
      if (tool === 'mask') {
        setMasks((prev) => [...prev, { x, y, w, h }]);
      } else {
        setCrop({ x, y, w, h });
      }
    }
    setDragStart(null);
    setDragCurrent(null);
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    setDragStart(null);
    setDragCurrent(null);
  };

  const handleConfirm = () => {
    if (busy) return;
    const img = imgRef.current;
    if (!img) return;
    if (masks.length === 0 && !confirmedNoMask) {
      setError('Please check the confirmation box below or black out any private lines before scanning.');
      return;
    }
    setError(null);

    const sx = Math.floor(crop.x * img.naturalWidth);
    const sy = Math.floor(crop.y * img.naturalHeight);
    const sw = Math.max(1, Math.ceil(crop.w * img.naturalWidth));
    const sh = Math.max(1, Math.ceil(crop.h * img.naturalHeight));

    const widthScale = MAX_OUT_WIDTH / sw;
    const heightScale = MAX_OUT_HEIGHT / sh;
    const outScale = Math.min(1, widthScale, heightScale);
    const ow = Math.max(1, Math.round(sw * outScale));
    const oh = Math.max(1, Math.round(sh * outScale));

    const out = document.createElement('canvas');
    out.width = ow;
    out.height = oh;
    const ctx = out.getContext('2d');
    if (!ctx) {
      setError('Canvas export is unavailable on this browser.');
      return;
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, ow, oh);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, ow, oh);

    // Outward-rounded solid black rectangles guarantee masked edges are never leaked
    ctx.fillStyle = '#000000';
    for (const m of masks) {
      const mx = Math.floor(((m.x * img.naturalWidth - sx) / sw) * ow);
      const my = Math.floor(((m.y * img.naturalHeight - sy) / sh) * oh);
      const mw = Math.ceil(((m.w * img.naturalWidth) / sw) * ow);
      const mh = Math.ceil(((m.h * img.naturalHeight) / sh) * oh);
      ctx.fillRect(mx, my, mw, mh);
    }

    const dataUrl = out.toDataURL('image/jpeg', 0.85);
    out.width = 0;
    out.height = 0;

    if (!dataUrl || dataUrl === 'data:,') {
      setError('Your browser ran out of memory exporting this photo. Try cropping tighter or using Paste/Type mode.');
      return;
    }
    if (dataUrl.length > 5_900_000) {
      setError('Cropped image is still too large (>4.4 MB). Crop tighter to just the item lines and try again.');
      return;
    }
    onConfirm(dataUrl);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 flex gap-2.5">
        <ShieldAlert className="w-5 h-5 shrink-0 text-amber-700 mt-0.5" />
        <div className="space-y-1">
          <p className="font-semibold text-sm">Manual redaction only in this version</p>
          <p>
            Drag to <strong>black out</strong> your membership #, barcode, payment card lines, and cashier name — or crop to just the items, warehouse #, and date. Pixels outside the crop and under black boxes are destroyed on your device before upload.
          </p>
          <p className="text-amber-900/90">
            Sent in memory to <strong>{processorName}</strong> for extraction and never stored by us. {trainingNotice}
          </p>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setTool('mask')}
          className={`min-h-[44px] flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium transition ${
            tool === 'mask'
              ? 'bg-slate-900 text-white'
              : 'bg-white border border-slate-300 text-slate-700'
          }`}
        >
          <Eraser className="w-4 h-4" />
          Black out
        </button>
        <button
          type="button"
          onClick={() => setTool('crop')}
          className={`min-h-[44px] flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium transition ${
            tool === 'crop'
              ? 'bg-slate-900 text-white'
              : 'bg-white border border-slate-300 text-slate-700'
          }`}
        >
          <Crop className="w-4 h-4" />
          Crop box
        </button>
        <button
          type="button"
          onClick={() => setMasks((prev) => prev.slice(0, -1))}
          disabled={masks.length === 0}
          className="min-h-[44px] flex items-center gap-1 px-3 py-2 rounded-lg text-sm bg-white border border-slate-300 text-slate-700 disabled:opacity-40"
        >
          <Undo2 className="w-4 h-4" />
          Undo
        </button>
        <button
          type="button"
          onClick={() => {
            setMasks([]);
            setCrop({ x: 0.02, y: 0.08, w: 0.96, h: 0.84 });
          }}
          className="min-h-[44px] flex items-center gap-1 px-3 py-2 rounded-lg text-sm bg-white border border-slate-300 text-slate-700"
        >
          <RotateCcw className="w-4 h-4" />
          Reset
        </button>
      </div>

      <div className="rounded-xl overflow-hidden border border-slate-300 bg-slate-900 flex justify-center">
        {loaded ? (
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            className="max-h-[58vh] w-auto max-w-full touch-none cursor-crosshair select-none"
          />
        ) : (
          <div className="py-16 text-slate-300 text-sm">Loading photo…</div>
        )}
      </div>

      {masks.length === 0 && (
        <label className="flex items-start gap-2.5 rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={confirmedNoMask}
            onChange={(e) => {
              setConfirmedNoMask(e.target.checked);
              if (e.target.checked) setError(null);
            }}
            className="mt-0.5 rounded border-slate-300 w-4 h-4 shrink-0"
          />
          <span>
            I checked that my membership #, barcode, card digits, and cashier name are cropped out or not visible in this photo.
          </span>
        </label>
      )}

      <div className="flex gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (masks.length > 0 && !window.confirm('Discard this photo and your blackout marks?')) return;
            onCancel();
          }}
          className="flex-1 min-h-[48px] px-3 py-3 rounded-xl border border-slate-300 bg-white font-medium text-sm text-slate-700 disabled:opacity-50"
        >
          Different photo
        </button>
        <button
          type="button"
          onClick={handleConfirm}
          disabled={!loaded || busy}
          className="flex-1 min-h-[48px] px-3 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm disabled:opacity-50"
        >
          {busy ? 'Scanning…' : 'Scan redacted receipt'}
        </button>
      </div>
    </div>
  );
};
