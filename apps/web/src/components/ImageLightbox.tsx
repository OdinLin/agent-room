import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  filename?: string;
  onClose: () => void;
}

export function ImageLightbox({ src, alt, filename, onClose }: ImageLightboxProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [zoomMode, setZoomMode] = useState<'fit' | 'actual'>('fit');
  const [scale, setScale] = useState<number>(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  const resetFit = useCallback(() => {
    setZoomMode('fit');
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback((factor: number) => {
    setZoomMode('actual');
    setScale(prev => Math.max(0.25, Math.min(5, Number((prev * factor).toFixed(3)))));
  }, []);

  // Lock background page scroll while lightbox is open
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  // Non-passive wheel listener so preventDefault never warns in console
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0018);
      setZoomMode('actual');
      setScale(prev => Math.max(0.25, Math.min(5, Number((prev * factor).toFixed(3)))));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Keyboard shortcuts: Esc close, +/- zoom, 0 fit, 1 actual 100%
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomBy(1.25);
      } else if (e.key === '-') {
        e.preventDefault();
        zoomBy(1 / 1.25);
      } else if (e.key === '0') {
        e.preventDefault();
        resetFit();
      } else if (e.key === '1') {
        e.preventDefault();
        setZoomMode('actual');
        setScale(1);
        setOffset({ x: 0, y: 0 });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, zoomBy, resetFit]);

  const label = (alt || filename || 'Image preview').trim();
  const downloadName = filename || alt || 'image';

  return createPortal(
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${label}`}
      data-image-lightbox="true"
      className="fixed inset-0 z-[100] flex flex-col bg-slate-950/90 backdrop-blur-sm select-none"
      onClick={onClose}
      onMouseMove={e => {
        if (!dragging) return;
        setOffset({
          x: e.clientX - dragOriginRef.current.x,
          y: e.clientY - dragOriginRef.current.y,
        });
      }}
      onMouseUp={() => setDragging(false)}
      onMouseLeave={() => setDragging(false)}
    >
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-slate-950/95 px-4 py-2.5 text-xs text-white"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="max-w-[40vw] truncate font-semibold">{label}</span>
          {naturalSize && (
            <span className="shrink-0 font-mono text-[11px] text-white/55">
              {naturalSize.width} × {naturalSize.height}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => zoomBy(1 / 1.25)}
            title="Zoom out (-)"
            aria-label="Zoom out"
            className="rounded-md border border-white/15 bg-white/10 px-2 py-1 font-mono hover:bg-white/20"
          >
            −
          </button>
          <span className="min-w-[48px] text-center font-mono text-[11px] text-white/80">
            {zoomMode === 'fit' ? 'Fit' : `${Math.round(scale * 100)}%`}
          </span>
          <button
            type="button"
            onClick={() => zoomBy(1.25)}
            title="Zoom in (+)"
            aria-label="Zoom in"
            className="rounded-md border border-white/15 bg-white/10 px-2 py-1 font-mono hover:bg-white/20"
          >
            +
          </button>
          <button
            type="button"
            onClick={resetFit}
            title="Fit to window (0)"
            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              zoomMode === 'fit'
                ? 'border-accent bg-accent text-white'
                : 'border-white/15 bg-white/10 text-white/85 hover:bg-white/20'
            }`}
          >
            Fit
          </button>
          <button
            type="button"
            onClick={() => {
              setZoomMode('actual');
              setScale(1);
              setOffset({ x: 0, y: 0 });
            }}
            title="Actual size (1)"
            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              zoomMode === 'actual' && scale === 1
                ? 'border-accent bg-accent text-white'
                : 'border-white/15 bg-white/10 text-white/85 hover:bg-white/20'
            }`}
          >
            100%
          </button>
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-md border border-white/15 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/90 hover:bg-white/20"
          >
            Open
          </a>
          <a
            href={src}
            download={downloadName}
            className="rounded-md border border-white/15 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/90 hover:bg-white/20"
          >
            Download
          </a>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close image preview"
            className="ml-1 rounded-md border border-white/20 bg-white/15 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/25"
          >
            Close (Esc)
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-8">
        <img
          src={src}
          alt={label}
          referrerPolicy="no-referrer"
          draggable={false}
          onClick={e => e.stopPropagation()}
          onDoubleClick={e => {
            e.stopPropagation();
            if (zoomMode === 'fit') {
              setZoomMode('actual');
              setScale(1);
              setOffset({ x: 0, y: 0 });
            } else {
              resetFit();
            }
          }}
          onMouseDown={e => {
            if (zoomMode === 'fit') return;
            e.stopPropagation();
            setDragging(true);
            dragOriginRef.current = { x: e.clientX - offset.x, y: e.clientY - offset.y };
          }}
          onLoad={e => {
            const img = e.currentTarget;
            if (img.naturalWidth && img.naturalHeight) {
              setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
            }
          }}
          style={
            zoomMode === 'fit'
              ? undefined
              : {
                  transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                  transformOrigin: 'center center',
                }
          }
          className={
            zoomMode === 'fit'
              ? 'max-h-full max-w-full cursor-zoom-in rounded-lg bg-white/5 object-contain shadow-2xl'
              : `max-h-none max-w-none rounded-lg bg-white/5 shadow-2xl ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`
          }
        />
      </div>

      <div className="shrink-0 pb-3 text-center">
        <span className="inline-block rounded-full bg-black/50 px-3 py-1 text-[11px] text-white/75">
          Scroll to zoom · Double-click for 100% · Drag to pan · Click backdrop or press Esc to close
        </span>
      </div>
    </div>,
    document.body,
  );
}
