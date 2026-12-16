/**
 * `events.settings.overlay`: the gallery's photo overlay (a holiday frame, a
 * band, a logo) and the ONE parser for it. Pure, client-safe. The geometry
 * is `geometry.ts`; rendering is `render.ts`; who sees what is `serve.ts`.
 *
 * Originals are never touched. When the overlay is live, guests get branded
 * COPIES (`brandedKey`) rendered per photo by the Inngest `overlay-render`
 * job, and the owner's own downloads stay originals.
 */
import {
  LOGO_SIZE_RANGE,
  MARGIN_RANGE,
  OPACITY_RANGE,
  OVERLAY_ANCHORS,
  OVERLAY_MODES,
  type OverlayAnchor,
  type OverlayMode,
} from "./geometry";

export interface OverlayPng {
  /** R2 key, pinned to `events/<id>/branding/overlay.` (see pinnedOverlayKey). */
  key: string;
  /** Natural size, recorded at upload so the preview needs no fetch to lay out. */
  width: number;
  height: number;
}

export interface OverlaySettings {
  enabled: boolean;
  mode: OverlayMode;
  anchor: OverlayAnchor;
  /** Logo only: % of the photo's shorter side. */
  sizePct: number;
  /** Logo only: % of the shorter side. */
  marginPct: number;
  opacityPct: number;
  png?: OverlayPng;
  /** Optional second PNG, drawn on vertical photos in every mode. */
  portraitPng?: OverlayPng;
}

export const DEFAULT_OVERLAY_SETTINGS: OverlaySettings = {
  enabled: false,
  mode: "band",
  anchor: "b",
  sizePct: 15,
  marginPct: 3,
  opacityPct: 100,
};

/** PNG or WebP: both carry transparency, which an overlay needs. */
export const OVERLAY_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/webp": "webp",
};

export const OVERLAY_MAX_BYTES = 10 * 1024 * 1024;

/** Every upload gets a new key, so a replacement always changes the render hash. */
export function overlayPngKey(eventId: string, ext: string, version: string): string {
  return `events/${eventId}/branding/overlay.${version}.${ext}`;
}

/**
 * Settings are owner-writable JSONB, so every key read from them is pinned to
 * this event's branding folder before anything dereferences it (the IDOR
 * class of lessons #2/#14, the same guard as `pinnedCoverLogoKey`).
 */
export function pinnedOverlayKey(eventId: string, key: unknown): string | undefined {
  return typeof key === "string" &&
    key.startsWith(`events/${eventId}/branding/overlay.`) &&
    !key.includes("..")
    ? key
    : undefined;
}

function num(v: unknown, fallback: number, lo: number, hi: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function parsePng(raw: unknown): OverlayPng | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const w = r.width;
  const h = r.height;
  if (typeof r.key !== "string" || !r.key) return undefined;
  if (typeof w !== "number" || typeof h !== "number" || !(w > 0) || !(h > 0)) return undefined;
  return { key: r.key, width: Math.round(w), height: Math.round(h) };
}

/** The one parse point. Unknown values fall back to the defaults. */
export function normalizeOverlaySettings(raw: unknown): OverlaySettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_OVERLAY_SETTINGS;
  const png = parsePng(r.png);
  const portraitPng = parsePng(r.portraitPng);
  return {
    enabled: r.enabled === true,
    mode: OVERLAY_MODES.includes(r.mode as OverlayMode) ? (r.mode as OverlayMode) : d.mode,
    anchor: OVERLAY_ANCHORS.includes(r.anchor as OverlayAnchor) ? (r.anchor as OverlayAnchor) : d.anchor,
    sizePct: num(r.sizePct, d.sizePct, LOGO_SIZE_RANGE.min, LOGO_SIZE_RANGE.max),
    marginPct: num(r.marginPct, d.marginPct, MARGIN_RANGE.min, MARGIN_RANGE.max),
    opacityPct: num(r.opacityPct, d.opacityPct, OPACITY_RANGE.min, OPACITY_RANGE.max),
    ...(png ? { png } : {}),
    ...(portraitPng ? { portraitPng } : {}),
  };
}

/** Settings with both PNG keys pinned to the event; an unpinnable PNG is dropped. */
export function sanitizeOverlayForEvent(eventId: string, s: OverlaySettings): OverlaySettings {
  const pin = (p: OverlayPng | undefined) =>
    p && pinnedOverlayKey(eventId, p.key) ? p : undefined;
  const png = pin(s.png);
  const portraitPng = pin(s.portraitPng);
  const { png: _a, portraitPng: _b, ...rest } = s;
  void _a;
  void _b;
  return { ...rest, ...(png ? { png } : {}), ...(portraitPng ? { portraitPng } : {}) };
}

/**
 * Is the overlay in force for guests? Switched on AND a (pinned) PNG exists.
 * Switched on with no PNG is "not yet", and photos are served as they are.
 */
export function overlayIsLive(eventId: string, raw: unknown): boolean {
  const s = sanitizeOverlayForEvent(eventId, normalizeOverlaySettings(raw));
  return s.enabled && !!s.png;
}
