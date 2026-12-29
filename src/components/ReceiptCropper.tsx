import React, { useEffect, useRef, useState } from 'react';
import { Crop, Eraser, RotateCcw, ShieldCheck, Undo2 } from 'lucide-react';

interface Rect {
  x: number; // normalized 0..1 relative to image
  y: number;
  w: number;
  h: number;
}

interface ReceiptCropperProps {
  file: File;
  onCancel: () => void;
  onConfirm: (redactedJpegDataUrl: string) => void;
}

const MAX_DIM = 1600; // safe ceiling for iOS Safari / iPadOS WebKit canvas memory

/**
 * v1 Guided Crop + Touch/Stylus Blackout Canvas.
 * Runs 100% locally in the browser:
 *  - Downscales high-res phone photos safely for WebKit
 *  - Lets users crop header/footer and drag solid blackout rectangles over member # / card lines
 *  - Re-encodes to a fresh JPEG canvas (destroys masked pixels + strips all EXIF metadata)
 */
export const ReceiptCropper: React.FC<ReceiptCropperProps> = ({ file, onCancel, onConfirm }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [tool, setTool] = useState<'mask' | 'crop'>('mask');
  const [crop, setCrop] = useState<Rect>({ x: 0.02, y: 0.08, w: 0.96, h: 0.84 });
  const [masks, setMasks] = useState<Rect[]>([]);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (!active) return;
      imgRef.current = img;
      setLoaded(true);
    };
    img.onerror = () => {
      if (!active) return;
      setError('Could not load that image. Try taking a JPEG/PNG photo.');
    };
    img.src = url;
    return () => {
      active = false;
      URL.revokeObjectURL(url);
    };
  }, [file]);

  // Draw preview with crop shading and solid black masks
  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !loaded) return;

    const scale = Math.min(1, 900 / Math.max(img.naturalWidth, img.naturalHeight));
    const cw = Math.max(1, Math.round(img.naturalWidth * scale));
    const ch = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.width = cw;
    canvas.height = ch;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);

    // Dim area outside crop box
    ctx.fillStyle = 'rgba(15, 23, 42, 0.52)';
    const cx = crop.x * cw;
    const cy = crop.y * ch;
    const crw = crop.w * cw;
    const crh = crop.h * ch;
    ctx.fillRect(0, 0, cw, cy);
    ctx.fillRect(0, cy + crh, cw, ch - (cy + crh));
    ctx.fillRect(0, cy, cx, crh);
    ctx.fillRect(cx + crw, cy, cw - (cx + crw), crh);

    // Crop border
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 3;
    ctx.strokeRect(cx, cy, crw, crh);

    // Solid blackout masks
    ctx.fillStyle = '#020617';
    for (const m of masks) {
      ctx.fillRect(m.x * cw, m.y * ch, m.w * cw, m.h * ch);
    }

    // Active drag preview
    if (dragStart && dragCurrent) {
      const rx = Math.min(dragStart.x, dragCurrent.x) * cw;
      const ry = Math.min(dragStart.y, dragCurrent.y) * ch;
      const rw = Math.abs(dragCurrent.x - dragStart.x) * cw;
      const rh = Math.abs(dragCurrent.y - dragStart.y) * ch;
      if (tool === 'mask') {
        ctx.fillStyle = 'rgba(2, 6, 23, 0.8)';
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
  }, [loaded, crop, masks, dragStart, dragCurrent, tool]);

  const getNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getNormalizedPoint(e);
    setDragStart(pt);
    setDragCurrent(pt);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragStart) return;
    setDragCurrent(getNormalizedPoint(e));
  };

  const handlePointerUp = () => {
    if (!dragStart || !dragCurrent) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }
    const x = Math.min(dragStart.x, dragCurrent.x);
    const y = Math.min(dragStart.y, dragCurrent.y);
    const w = Math.abs(dragCurrent.x - dragStart.x);
    const h = Math.abs(dragCurrent.y - dragStart.y);

    if (w > 0.02 && h > 0.01) {
      if (tool === 'mask') {
        setMasks((prev) => [...prev, { x, y, w, h }]);
      } else {
        setCrop({ x, y, w, h });
      }
    }
    setDragStart(null);
    setDragCurrent(null);
  };

  const handleConfirm = () => {
    const img = imgRef.current;
    if (!img) return;

    const sx = crop.x * img.naturalWidth;
    const sy = crop.y * img.naturalHeight;
    const sw = Math.max(1, crop.w * img.naturalWidth);
    const sh = Math.max(1, crop.h * img.naturalHeight);

    const outScale = Math.min(1, MAX_DIM / Math.max(sw, sh));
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

    // Draw cropped region only (strips all EXIF metadata)
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, ow, oh);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, ow, oh);

    // Burn permanent opaque blackout boxes into output pixels
    ctx.fillStyle = '#000000';
    for (const m of masks) {
      const mx = ((m.x * img.naturalWidth - sx) / sw) * ow;
      const my = ((m.y * img.naturalHeight - sy) / sh) * oh;
      const mw = ((m.w * img.naturalWidth) / sw) * ow;
      const mh = ((m.h * img.naturalHeight) / sh) * oh;
      ctx.fillRect(mx, my, mw, mh);
    }

    const dataUrl = out.toDataURL('image/jpeg', 0.85);
    onConfirm(dataUrl);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 flex gap-2.5">
        <ShieldCheck className="w-5 h-5 shrink-0 text-emerald-700 mt-0.5" />
        <div>
          <p className="font-semibold">Cover private details before scanning</p>
          <p className="text-emerald-800/90 text-xs mt-0.5">
            Drag to black out your member number, barcode, and card lines — or crop to just the items, warehouse #, and date. Pixels outside the crop and under black boxes are removed on your device before upload, and photos are never stored.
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
          className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium transition ${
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
          className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium transition ${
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
          className="flex items-center gap-1 px-3 py-2 rounded-lg text-sm bg-white border border-slate-300 text-slate-700 disabled:opacity-40"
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
          className="flex items-center gap-1 px-3 py-2 rounded-lg text-sm bg-white border border-slate-300 text-slate-700"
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
            onPointerCancel={handlePointerUp}
            className="max-h-[58vh] w-auto max-w-full touch-none cursor-crosshair select-none"
          />
        ) : (
          <div className="py-16 text-slate-300 text-sm">Loading photo…</div>
        )}
      </div>

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 py-3 rounded-xl border border-slate-300 bg-white font-medium text-slate-700"
        >
          Choose different photo
        </button>
        <button
          type="button"
          onClick={handleConfirm}
          disabled={!loaded}
          className="flex-1 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold disabled:opacity-50"
        >
          Scan redacted receipt
        </button>
      </div>
    </div>
  );
};
