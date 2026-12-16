"use client";

/**
 * Design > Overlay: a frame, band or logo drawn on every photo guests get.
 * The preview lays the PNG out with `overlayLayers`, the same function the
 * renderer uses, on three of the gallery's own photos (a horizontal, a
 * vertical, and a third shape), so what is shown here is what guests get.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Upload, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  LOGO_SIZE_RANGE,
  MARGIN_RANGE,
  OPACITY_RANGE,
  overlayLayers,
  placementAsPercent,
  shapeOf,
  type OverlayAnchor,
  type OverlayMode,
} from "@/lib/overlay/geometry";
import type { OverlayPng, OverlaySettings } from "@/lib/overlay/settings";
import type { OverlayPiece } from "@/lib/overlay/pieces";
import { Seg, SliderRow } from "./CoverLayoutTab";

export interface OverlayPreviewImage {
  id: string;
  thumbnailUrl: string;
  thumbnailLgUrl?: string;
  width?: number | null;
  height?: number | null;
  mediaType?: "image" | "video";
}

const MODE_COPY: Record<OverlayMode, string> = {
  frame: "Drawn over the whole photo. Best for borders on every edge.",
  band: "A full-width strip on the top or bottom edge. Keeps its shape on vertical photos.",
  split: "Each piece keeps its own corner or edge, all at one size. For designs with a top and a bottom.",
  logo: "A mark in one spot, sized from the photo's shorter side.",
};

const CHECKER: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, #e7e5e4 25%, transparent 25%, transparent 75%, #e7e5e4 75%), linear-gradient(45deg, #e7e5e4 25%, transparent 25%, transparent 75%, #e7e5e4 75%)",
  backgroundSize: "12px 12px",
  backgroundPosition: "0 0, 6px 6px",
  backgroundColor: "#f5f5f4",
};

export function OverlayTab({
  eventId,
  overlay,
  onChange,
  images,
}: {
  eventId: string;
  overlay: OverlaySettings;
  onChange: (partial: Partial<OverlaySettings>) => void;
  images?: OverlayPreviewImage[];
}) {
  const split = overlay.mode === "split";
  const main = usePng(eventId, overlay.png?.key, split);
  const portrait = usePng(eventId, overlay.portraitPng?.key, split);
  const mainUrl = main.url;
  const portraitUrl = portrait.url;
  const { status, retry } = useOverlayStatus(eventId, overlay);

  return (
    <div>
      <p className="text-[12px] text-stone-500 leading-relaxed mb-5">
        A frame, band or logo on every photo guests see and download. Your
        originals, and your own downloads from here, stay clean.
      </p>

      <label className="flex items-center justify-between mb-6 cursor-pointer group">
        <span className="text-[13px] font-medium text-stone-700 group-hover:text-stone-900 transition-colors">
          Show on guest photos
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={overlay.enabled}
          onClick={() => onChange({ enabled: !overlay.enabled })}
          className={cn(
            "relative inline-flex h-5 w-9 items-center rounded-full transition-colors duration-200 cursor-pointer",
            overlay.enabled ? "bg-stone-900" : "bg-stone-300"
          )}
        >
          <span
            className={cn(
              "inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform duration-200",
              overlay.enabled ? "translate-x-[18px]" : "translate-x-[3px]"
            )}
          />
        </button>
      </label>

      <div className="space-y-6">
        <PngPicker
          eventId={eventId}
          label="Overlay image"
          hint="PNG or WebP with a transparent area"
          png={overlay.png}
          url={mainUrl}
          mode={overlay.mode}
          onUploaded={(png) => onChange({ png })}
        />

        {overlay.png && (
          <>
            <OverlayPreview
              overlay={overlay}
              mainUrl={mainUrl}
              portraitUrl={portraitUrl}
              pieces={main.pieces}
              portraitPieces={portrait.pieces}
              mainSize={main.size}
              portraitSize={portrait.size}
              piecesError={main.piecesError ?? portrait.piecesError}
              piecesErrorIn={main.piecesError ? "main" : "vertical"}
              images={images}
            />

            {overlay.enabled && status && <StatusLine status={status} onRetry={retry} />}

            <div>
              <Seg<OverlayMode>
                label="Placement"
                value={overlay.mode}
                onChange={(mode) => onChange({ mode })}
                options={[
                  { value: "frame", label: "Frame" },
                  { value: "band", label: "Band" },
                  { value: "split", label: "Split" },
                  { value: "logo", label: "Logo" },
                ]}
              />
              <p className="mt-2 text-[11px] text-stone-400 leading-relaxed">{MODE_COPY[overlay.mode]}</p>
            </div>

            {overlay.mode === "band" && (
              <Seg<"top" | "bottom">
                label="Edge"
                value={overlay.anchor.startsWith("t") ? "top" : "bottom"}
                onChange={(edge) => onChange({ anchor: edge === "top" ? "t" : "b" })}
                options={[
                  { value: "top", label: "Top" },
                  { value: "bottom", label: "Bottom" },
                ]}
              />
            )}

            {overlay.mode === "logo" && (
              <>
                <AnchorGrid value={overlay.anchor} onChange={(anchor) => onChange({ anchor })} />
                <SliderRow
                  label="Size"
                  valueLabel={`${overlay.sizePct}%`}
                  min={LOGO_SIZE_RANGE.min}
                  max={LOGO_SIZE_RANGE.max}
                  step={1}
                  value={overlay.sizePct}
                  onChange={(sizePct) => onChange({ sizePct })}
                />
                <SliderRow
                  label="Margin"
                  valueLabel={`${overlay.marginPct}%`}
                  min={MARGIN_RANGE.min}
                  max={MARGIN_RANGE.max}
                  step={1}
                  value={overlay.marginPct}
                  onChange={(marginPct) => onChange({ marginPct })}
                />
              </>
            )}

            <SliderRow
              label="Opacity"
              valueLabel={`${overlay.opacityPct}%`}
              min={OPACITY_RANGE.min}
              max={OPACITY_RANGE.max}
              step={5}
              value={overlay.opacityPct}
              onChange={(opacityPct) => onChange({ opacityPct })}
            />

            <div>
              <PngPicker
                eventId={eventId}
                label="Vertical photos (optional)"
                hint="A second version drawn for vertical photos"
                png={overlay.portraitPng}
                url={portraitUrl}
                mode={overlay.mode}
                onUploaded={(portraitPng) => onChange({ portraitPng })}
              />
              {overlay.portraitPng && (
                <button
                  type="button"
                  onClick={() => onChange({ portraitPng: undefined })}
                  className="mt-2 inline-flex items-center gap-1 text-[11px] text-stone-400 hover:text-stone-700 cursor-pointer"
                >
                  <X size={12} /> Use the main image on vertical photos too
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ─── Preview ─── */

/**
 * Up to three of the gallery's photos, one of each shape it has, each with the
 * overlay laid on by the same geometry the renderer uses.
 */
function pickSamples(images: OverlayPreviewImage[] | undefined): OverlayPreviewImage[] {
  const usable = (images ?? []).filter(
    (i) => i.mediaType !== "video" && (i.width ?? 0) > 0 && (i.height ?? 0) > 0
  );
  const byShape = new Map<string, OverlayPreviewImage>();
  for (const img of usable) {
    const s = shapeOf(img.width!, img.height!);
    if (!byShape.has(s)) byShape.set(s, img);
  }
  const out = ["landscape", "portrait", "square"]
    .map((s) => byShape.get(s))
    .filter((x): x is OverlayPreviewImage => !!x);
  // Fill to three with more photos so a one-shape gallery still shows variety.
  for (const img of usable) {
    if (out.length >= 3) break;
    if (!out.includes(img)) out.push(img);
  }
  return out.slice(0, 3);
}

function OverlayPreview({
  overlay,
  mainUrl,
  portraitUrl,
  pieces,
  portraitPieces,
  mainSize,
  portraitSize,
  piecesError,
  piecesErrorIn,
  images,
}: {
  overlay: OverlaySettings;
  mainUrl: string | null;
  portraitUrl: string | null;
  pieces: OverlayPiece[] | null;
  portraitPieces: OverlayPiece[] | null;
  mainSize: { width: number; height: number } | null;
  portraitSize: { width: number; height: number } | null;
  piecesError: "unreadable" | "retry" | null;
  piecesErrorIn: "main" | "vertical";
  images?: OverlayPreviewImage[];
}) {
  const samples = useMemo(() => pickSamples(images), [images]);
  if (!overlay.png || !mainUrl) return null;
  if (samples.length === 0) {
    return <p className="text-[11px] text-stone-400">The preview appears once the gallery has photos.</p>;
  }
  // Split draws from the server's pieces, which are in the design's REAL
  // pixels, so its geometry uses the real size too (the stored one is only
  // what the browser reported at upload).
  const split = overlay.mode === "split";
  const design = split && mainSize ? { ...overlay.png, ...mainSize } : overlay.png;
  const portraitDesign =
    split && portraitSize && overlay.portraitPng ? { ...overlay.portraitPng, ...portraitSize } : overlay.portraitPng;
  if (split && piecesError) {
    return (
      <p className="text-[11px] text-red-700">
        {piecesError === "unreadable"
          ? `The ${piecesErrorIn === "vertical" ? "vertical-photo image" : "image"} can't be split into pieces (nothing visible in it). Try another file, or another placement.`
          : "Couldn't read the image's pieces just now. Reopen this tab to try again."}
      </p>
    );
  }
  return (
    <div>
      <p className="text-[12px] font-medium text-stone-600 mb-2">Preview</p>
      <div className="flex items-end gap-2">
        {samples.map((img) => {
          const w = img.width!;
          const h = img.height!;
          const layers = overlayLayers({
            mode: overlay.mode,
            anchor: overlay.anchor,
            sizePct: overlay.sizePct,
            marginPct: overlay.marginPct,
            photoWidth: w,
            photoHeight: h,
            png: design,
            portraitPng: portraitDesign ?? null,
            pieces,
            portraitPieces,
          });
          return (
            <div
              key={img.id}
              className="relative overflow-hidden bg-stone-100 min-w-0"
              style={{ aspectRatio: `${w} / ${h}`, flex: `${w / h} 1 0` }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={img.thumbnailLgUrl ?? img.thumbnailUrl} alt="" className="absolute inset-0 h-full w-full object-cover" />
              {layers.map((l, i) => {
                const pct = placementAsPercent(l, w, h);
                const src = l.source === "portrait" && portraitUrl ? portraitUrl : mainUrl;
                const d = l.source === "portrait" && portraitDesign ? portraitDesign : design;
                const crop = l.crop ?? { x: 0, y: 0, width: d.width, height: d.height };
                // The layer's box clips; the whole design sits inside it, scaled
                // and shifted so only the crop shows (the renderer's extract).
                return (
                  <div
                    key={i}
                    className="absolute overflow-hidden pointer-events-none"
                    style={{
                      left: `${pct.left}%`,
                      top: `${pct.top}%`,
                      width: `${pct.width}%`,
                      height: `${pct.height}%`,
                      opacity: overlay.opacityPct / 100,
                    }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={src}
                      alt=""
                      className="absolute max-w-none"
                      style={{
                        left: `${(-crop.x / crop.width) * 100}%`,
                        top: `${(-crop.y / crop.height) * 100}%`,
                        width: `${(d.width / crop.width) * 100}%`,
                        height: `${(d.height / crop.height) * 100}%`,
                      }}
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ─── Progress ─── */

interface OverlayStatus {
  live: boolean;
  total?: number;
  current?: number;
  missing?: number;
  /** Photos the job gave up on for this look (they keep any earlier copy). */
  failed?: number;
  /** Photos the job still has to render (the server's own count). */
  owed?: number;
  /** The saved image is not this gallery's (e.g. carried over by a duplicate). */
  broken?: boolean;
  /** The saved image is gone from storage. */
  pngMissing?: boolean;
}

/** Nothing left for the job to do: every photo is framed or given up on. */
function settled(s: OverlayStatus | null): boolean {
  if (!s?.live) return false;
  if (s.broken || s.pngMissing) return true;
  return s.owed === 0;
}

/** Polls the render progress while the overlay is on and not finished. */
function useOverlayStatus(eventId: string, overlay: OverlaySettings) {
  const [status, setStatus] = useState<OverlayStatus | null>(null);
  // Bumped by Retry, so the poll restarts at the fast pace at once.
  const [nudge, setNudge] = useState(0);
  // Re-read whenever the look changes (the settings save is debounced, so
  // the first read may still see the previous look; the poll catches up).
  const lookKey = JSON.stringify({ ...overlay, enabled: undefined });
  useEffect(() => {
    if (!overlay.enabled || !overlay.png) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const res = await fetch(`/api/events/${eventId}/overlay-status`, { cache: "no-store" });
        const data = res.ok ? ((await res.json()) as OverlayStatus) : null;
        if (cancelled) return;
        if (data) setStatus(data);
        timer = setTimeout(tick, settled(data) ? 30_000 : 4_000);
      } catch {
        if (!cancelled) timer = setTimeout(tick, 10_000);
      }
    };
    timer = setTimeout(tick, nudge ? 600 : 1_200);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [eventId, overlay.enabled, overlay.png, lookKey, nudge]);

  const retry = useCallback(async () => {
    const res = await fetch(`/api/events/${eventId}/overlay-status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ retry: true }),
    });
    if (res.ok) setNudge((n) => n + 1);
    return res.ok;
  }, [eventId]);

  return { status, retry };
}

function StatusLine({ status, onRetry }: { status: OverlayStatus; onRetry: () => Promise<boolean> }) {
  const [retrying, setRetrying] = useState(false);
  if (!status.live) return null;

  if (status.broken || status.pngMissing) {
    return (
      <div className="border-t border-stone-100 pt-3">
        <p className="text-[12px] font-medium text-red-700">
          {status.broken
            ? "This overlay image belongs to another gallery."
            : "The overlay image is missing."}
        </p>
        <p className="mt-1 text-[11px] text-stone-500 leading-relaxed">
          Upload it again to keep framing photos. Until then guests see only photos that
          already have the overlay.
        </p>
      </div>
    );
  }

  if (status.total == null || status.current == null) return null;
  const { total, current, missing = 0, failed = 0 } = status;
  const done = settled(status);
  return (
    <div className="border-t border-stone-100 pt-3">
      <div className="flex items-baseline justify-between text-[12px]">
        <span className="font-medium text-stone-700">
          {!done
            ? "Adding the overlay"
            : failed === 0
              ? `All ${total.toLocaleString()} photos have the overlay`
              : `${current.toLocaleString()} of ${total.toLocaleString()} photos have the overlay`}
        </span>
        {!done && (
          <span className="text-stone-400 tabular-nums">
            {current.toLocaleString()} of {total.toLocaleString()}
          </span>
        )}
      </div>
      {!done && (
        <>
          <div className="mt-2 h-[3px] bg-stone-100">
            <div
              className="h-full bg-emerald-500 transition-[width] duration-500"
              style={{ width: `${total ? (current / total) * 100 : 0}%` }}
            />
          </div>
          {missing > 0 && (
            <p className="mt-2 text-[11px] text-stone-400 leading-relaxed">
              Guests do not see {missing.toLocaleString()} {missing === 1 ? "photo" : "photos"} until
              {missing === 1 ? " it has" : " they have"} the overlay. Photos that already have an
              earlier version keep showing it until the new one is ready.
            </p>
          )}
        </>
      )}
      {failed > 0 && (
        <div className="mt-2 flex items-baseline justify-between gap-3">
          <p className="text-[11px] text-red-700 leading-relaxed">
            {failed.toLocaleString()} {failed === 1 ? "photo" : "photos"} could not be framed with
            this design. Guests see {failed === 1 ? "its" : "their"} earlier version, or nothing if
            there is none.
          </p>
          <button
            type="button"
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              await onRetry();
              setRetrying(false);
            }}
            className="shrink-0 text-[11px] font-medium text-stone-700 underline underline-offset-2 hover:text-stone-900 disabled:opacity-50 cursor-pointer"
          >
            {retrying ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}
    </div>
  );
}

/* ─── Controls ─── */

const ANCHOR_LABEL: Record<OverlayAnchor, string> = {
  tl: "Top left", t: "Top", tr: "Top right",
  l: "Left", c: "Center", r: "Right",
  bl: "Bottom left", b: "Bottom", br: "Bottom right",
};

function AnchorGrid({ value, onChange }: { value: OverlayAnchor; onChange: (a: OverlayAnchor) => void }) {
  const order: OverlayAnchor[] = ["tl", "t", "tr", "l", "c", "r", "bl", "b", "br"];
  return (
    <div>
      <p className="text-[12px] font-medium text-stone-600 mb-2">Position</p>
      <div className="grid grid-cols-3 gap-1 w-[96px] p-1 bg-stone-100 rounded">
        {order.map((a) => (
          <button
            key={a}
            type="button"
            aria-label={ANCHOR_LABEL[a]}
            aria-pressed={value === a}
            title={ANCHOR_LABEL[a]}
            onClick={() => onChange(a)}
            className={cn(
              "h-7 rounded flex items-center justify-center cursor-pointer transition-colors",
              value === a ? "bg-white shadow-sm" : "hover:bg-stone-200/70"
            )}
          >
            <span className={cn("block h-1.5 w-1.5 rounded-full", value === a ? "bg-stone-900" : "bg-stone-300")} />
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Resolve a saved PNG key to a viewable URL and, for split mode, its pieces.
 * The pieces come from the server's own loader (the renderer's), never from a
 * second detector in the browser, so the preview cuts where the photos will.
 */
function usePng(eventId: string, key: string | undefined, withPieces: boolean) {
  const [state, setState] = useState<{
    key: string;
    url: string | null;
    /** When the URL was signed; signed URLs last an hour. */
    signedAt: number;
    withPieces: boolean;
    pieces: OverlayPiece[] | null;
    /** The design's real size, from the server's decode (split only). */
    size: { width: number; height: number } | null;
    piecesError: "unreadable" | "retry" | null;
  } | null>(null);
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const q = `key=${encodeURIComponent(key)}${withPieces ? "&pieces=1" : ""}`;
    fetch(`/api/events/${eventId}/overlay-png?${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d?.url) return;
        setState((prev) => {
          // Same image, same URL: switching modes must not reload (and flash)
          // it, while the old signature still has a good while left.
          const keep = prev?.key === key && prev.url && Date.now() - prev.signedAt < 45 * 60_000;
          return {
            key,
            url: keep ? prev.url : d.url,
            signedAt: keep ? prev.signedAt : Date.now(),
            withPieces,
            pieces: Array.isArray(d.pieces) ? d.pieces : null,
            size:
              typeof d.width === "number" && typeof d.height === "number"
                ? { width: d.width, height: d.height }
                : null,
            piecesError: d.piecesError === "unreadable" || d.piecesError === "retry" ? d.piecesError : null,
          };
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [eventId, key, withPieces]);
  const current = key && state?.key === key ? state : null;
  // Pieces asked for under another mode are not trusted to be loaded.
  const fresh = current && current.withPieces === withPieces ? current : null;
  return {
    url: current?.url ?? null,
    pieces: fresh?.pieces ?? null,
    size: fresh?.size ?? null,
    piecesError: fresh?.piecesError ?? null,
  };
}

/** Share of fully transparent pixels, sampled on a small canvas. */
async function transparentShare(file: Blob): Promise<number | null> {
  try {
    const bmp = await createImageBitmap(file);
    const W = 96;
    const H = Math.max(1, Math.round((bmp.height / bmp.width) * W));
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    let clear = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 8) clear++;
    return clear / (W * H);
  } catch {
    return null;
  }
}

function PngPicker({
  eventId,
  label,
  hint,
  png,
  url,
  mode,
  onUploaded,
}: {
  eventId: string;
  label: string;
  hint: string;
  png?: OverlayPng;
  url: string | null;
  mode: OverlayMode;
  onUploaded: (png: OverlayPng) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [localUrl, setLocalUrl] = useState<string | null>(null);
  const preview = localUrl ?? url;

  const upload = async (file: File) => {
    setBusy(true);
    try {
      // Read the bytes first: an online-only Dropbox/iCloud file otherwise
      // fails at the PUT with a bare "Load failed" (see CoverLayoutTab).
      let bytes: ArrayBuffer;
      try {
        bytes = await file.arrayBuffer();
      } catch {
        throw new Error(
          "Couldn't read that file. If it lives in Dropbox or iCloud, download it first, then pick it again"
        );
      }
      const blob = new Blob([bytes], { type: file.type });
      const bmp = await createImageBitmap(blob).catch(() => null);
      if (!bmp) throw new Error("That file is not an image this browser can read");
      const size = { width: bmp.width, height: bmp.height };

      const res = await fetch(`/api/events/${eventId}/overlay-png`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileType: file.type, fileSize: file.size }),
      });
      if (!res.ok) {
        const { error } = await res.json().catch(() => ({ error: null }));
        throw new Error(error || "Failed to prepare upload");
      }
      const { uploadUrl, key } = await res.json();
      const put = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: blob,
      });
      if (!put.ok) throw new Error("Failed to upload the overlay");
      setLocalUrl(URL.createObjectURL(blob));
      onUploaded({ key, ...size });

      // A frame or band with no transparent area would hide the photo.
      const clear = mode === "logo" ? null : await transparentShare(blob);
      if (clear !== null && clear < 0.05) {
        toast.warning("This image has almost no transparent area, so it will cover most of each photo");
      } else {
        toast.success("Overlay uploaded");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to upload the overlay");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className="text-[12px] font-medium text-stone-600 mb-2">{label}</p>
      <label
        className={cn(
          "flex items-center gap-3 border-2 border-dashed border-stone-200 hover:border-stone-400 cursor-pointer transition-colors",
          preview ? "py-3 px-3" : "py-6 justify-center"
        )}
      >
        {preview ? (
          <>
            <span className="inline-flex items-center justify-center p-1.5 rounded shrink-0" style={CHECKER}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={preview} alt="" className="h-12 max-w-[120px] object-contain" />
            </span>
            <span className="text-[11px] text-stone-400 leading-snug">
              {busy ? "Uploading…" : "Click to replace"}
              {png && (
                <span className="block tabular-nums">
                  {png.width} × {png.height}
                </span>
              )}
            </span>
          </>
        ) : (
          <span className="text-[12px] text-stone-400 flex items-center gap-2">
            <Upload size={14} className="text-stone-300" />
            {busy ? "Uploading…" : hint}
          </span>
        )}
        <input
          type="file"
          accept="image/png,image/webp"
          className="hidden"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload(file);
            e.target.value = "";
          }}
        />
      </label>
    </div>
  );
}
