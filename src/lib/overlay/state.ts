/**
 * Server-side overlay state: the render hash and where branded copies live.
 * No sharp here, so request routes can import it cheaply.
 */
import { createHash } from "node:crypto";
import {
  normalizeOverlaySettings,
  sanitizeOverlayForEvent,
  type OverlaySettings,
} from "./settings";

/**
 * Bump when the renderer's OUTPUT changes for the same settings (encoder,
 * quality, sizes, compositing). A new version is a new hash, so every photo
 * is re-rendered and guests keep the old copies until theirs lands.
 */
export const OVERLAY_RENDER_VERSION = 1;

export type BrandedSize = "full" | "lg" | "md";

const HASH_RE = /^[0-9a-f]{16}$/;

/**
 * The identity of one rendered look. Includes the event id, so a photo merged
 * into another event never matches that event's hash (its files live under
 * the old event's folder). `enabled` is deliberately left out: switching the
 * overlay off and on again re-uses the copies already made.
 */
export function overlayHash(eventId: string, s: OverlaySettings): string {
  const logo = s.mode === "logo";
  const identity = {
    v: OVERLAY_RENDER_VERSION,
    eventId,
    mode: s.mode,
    anchor: s.mode === "frame" ? null : s.anchor,
    sizePct: logo ? s.sizePct : null,
    marginPct: logo ? s.marginPct : null,
    opacityPct: s.opacityPct,
    png: s.png?.key ?? null,
    portraitPng: s.portraitPng?.key ?? null,
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

export function isOverlayHash(v: unknown): v is string {
  return typeof v === "string" && HASH_RE.test(v);
}

/**
 * Where one branded copy lives. Throws on an id or hash that is not the
 * expected shape: a key is never built from anything that could walk out of
 * the event's folder.
 */
export function brandedKey(eventId: string, hash: string, size: BrandedSize, imageId: string): string {
  if (!isOverlayHash(hash)) throw new Error("brandedKey: bad hash");
  if (!/^[0-9a-f-]{36}$/i.test(imageId) || !/^[0-9a-f-]{36}$/i.test(eventId)) {
    throw new Error("brandedKey: bad id");
  }
  return `events/${eventId}/branded/${hash}/${size}/${imageId}.jpg`;
}

export interface LiveOverlay {
  settings: OverlaySettings;
  /** The hash the job renders towards now. */
  hash: string;
}

/**
 * The overlay in force for this event, or null when guests get photos as
 * they are (switched off, or no PNG yet). Keys are pinned before use.
 */
export function liveOverlay(eventId: string, eventSettings: unknown): LiveOverlay | null {
  const raw = (eventSettings as Record<string, unknown> | null | undefined)?.overlay;
  const settings = sanitizeOverlayForEvent(eventId, normalizeOverlaySettings(raw));
  if (!settings.enabled || !settings.png) return null;
  return { settings, hash: overlayHash(eventId, settings) };
}

/** The download filename of a branded copy: always a JPEG. */
export function brandedFilename(originalFilename: string): string {
  const base = originalFilename.replace(/\.[^./\\]+$/, "");
  return `${base || "photo"}.jpg`;
}
