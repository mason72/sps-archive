/**
 * Server-side overlay state: the render hash and where branded copies live.
 * No sharp here, so request routes can import it cheaply.
 */
import { createHash } from "node:crypto";
import { PIECES_VERSION } from "./pieces";
import {
  normalizeOverlaySettings,
  overlayPngKey,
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
    // Only what changes the pixels: a frame ignores the anchor, and a band
    // reads only its edge (tl, t and tr all draw the same top band).
    // Split ignores the anchor: every piece is pinned where the design puts it.
    anchor:
      s.mode === "frame" || s.mode === "split" ? null : s.mode === "band" ? bandEdge(s.anchor) : s.anchor,
    // Split's pieces come from the PNG's bytes (fixed per key) and the detector,
    // so a new detector must make a new look. ONLY for split: `undefined` is
    // dropped by JSON.stringify, so every frame/band/logo look keeps the hash
    // it had before split existed (a `null` here re-rendered every live look).
    pieces: s.mode === "split" ? PIECES_VERSION : undefined,
    sizePct: logo ? s.sizePct : null,
    marginPct: logo ? s.marginPct : null,
    opacityPct: s.opacityPct,
    png: s.png?.key ?? null,
    portraitPng: s.portraitPng?.key ?? null,
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

/** The edge a band is pinned to; geometry.ts reads a middle anchor as bottom. */
function bandEdge(anchor: string): "t" | "b" {
  return anchor.startsWith("t") ? "t" : "b";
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
  /**
   * Switched on with a PNG this event may not use (a key outside its own
   * branding folder, e.g. copied in by a duplicate). Still live, so guests get
   * only copies already made and nothing clean; the job renders nothing and
   * the Design panel says the image must be uploaded again.
   */
  broken?: true;
}

/**
 * The overlay in force for this event, or null when guests get photos as
 * they are (switched off, or no PNG chosen yet). Keys are pinned before use.
 * Fails CLOSED: switched on with a PNG that fails the pin is `broken`, never
 * "off", because "off" would hand guests the clean originals.
 */
export function liveOverlay(eventId: string, eventSettings: unknown): LiveOverlay | null {
  const raw = (eventSettings as Record<string, unknown> | null | undefined)?.overlay;
  const parsed = normalizeOverlaySettings(raw);
  if (!parsed.enabled || !parsed.png) return null;
  const settings = sanitizeOverlayForEvent(eventId, parsed);
  // A vertical PNG that fails the pin breaks it too: vertical photos would
  // otherwise quietly get the main PNG, which is not what the owner set.
  const brokenPin = !settings.png || (!!parsed.portraitPng && !settings.portraitPng);
  // The unpinned keys never leave this function: `settings` carries only what
  // passed the pin, so nothing downstream can dereference the bad key.
  if (brokenPin) return { settings, hash: overlayHash(eventId, parsed), broken: true };
  return { settings, hash: overlayHash(eventId, settings) };
}

/** The download filename of a branded copy: always a JPEG. */
export function brandedFilename(originalFilename: string): string {
  const base = originalFilename.replace(/\.[^./\\]+$/, "");
  return `${base || "photo"}.jpg`;
}

/**
 * The overlay settings for a DUPLICATE of an event: the same look, with each
 * PNG copied into the new event's own branding folder. A copy cannot keep a
 * pointer into the original's folder (the pin would refuse it, and the
 * overlay would sit "broken"). A PNG that will not copy is dropped and the
 * overlay switched off, so the copy never starts out broken. `copy` is the
 * R2 server-side copy, passed in so this stays testable without R2.
 */
export async function overlayForDuplicate(
  fromEventId: string,
  toEventId: string,
  raw: unknown,
  copy: (from: string, to: string, contentType: string) => Promise<void>
): Promise<OverlaySettings | undefined> {
  if (raw === undefined || raw === null) return undefined;
  const parsed = normalizeOverlaySettings(raw);
  const pinned = sanitizeOverlayForEvent(fromEventId, parsed);
  const version = Date.now().toString(36);
  const move = async (p: OverlaySettings["png"], suffix: string) => {
    if (!p) return undefined;
    const ext = p.key.split(".").pop() ?? "png";
    const to = overlayPngKey(toEventId, ext, `${version}${suffix}`);
    await copy(p.key, to, ext === "webp" ? "image/webp" : "image/png");
    return { ...p, key: to };
  };
  const { png: _a, portraitPng: _b, ...rest } = parsed;
  void _a;
  void _b;
  try {
    const png = await move(pinned.png, "");
    const portraitPng = await move(pinned.portraitPng, "p");
    const lostOne = (!!parsed.png && !png) || (!!parsed.portraitPng && !portraitPng);
    return {
      ...rest,
      enabled: rest.enabled && !lostOne,
      ...(png ? { png } : {}),
      ...(portraitPng ? { portraitPng } : {}),
    };
  } catch {
    return { ...rest, enabled: false };
  }
}
