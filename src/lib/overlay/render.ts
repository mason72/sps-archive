/**
 * Render one photo's branded copies: the original with the gallery's overlay
 * composited on, at full size plus the two grid sizes (lg 800, md 400). The
 * ORIGINAL is read and never written. Server-only (sharp).
 *
 * Placement is `overlayLayers` (geometry.ts), the same function the Design
 * preview draws with. The grid sizes are resized FROM the branded full image,
 * so the frame is identical at every size (text scales with the photo).
 */
import sharp from "sharp";
import { getObjectBuffer, getObjectSize, getThumbnailKey, isR2NotFound, uploadToR2 } from "@/lib/r2/client";
import { isUndecodableImageError } from "@/lib/thumbnails/generate";
import { overlayLayers, type OverlayLayer } from "./geometry";
import { findOverlayPieces, PIECES_GRID, type OverlayPiece } from "./pieces";
import type { OverlaySettings } from "./settings";
import { brandedKey, type BrandedSize } from "./state";

/** The grid sizes match the thumbnail generator's widths and qualities. */
const GRID_SIZES: { size: Exclude<BrandedSize, "full">; width: number; quality: number }[] = [
  { size: "lg", width: 800, quality: 85 },
  { size: "md", width: 400, quality: 80 },
];
/** Full-size copy: the guest's download. High enough to print from. */
const FULL_QUALITY = 90;
/** An overlay PNG is a design asset, not a photo; refuse anything absurd. */
const MAX_PNG_BYTES = 20 * 1024 * 1024;

export interface LoadedPng {
  buffer: Buffer;
  width: number;
  height: number;
  /**
   * Split mode only: the design's separate pieces (pieces.ts), and each one
   * already cut out of the design, in the same order. Cut once per job run,
   * not once per photo (review, 2026-12-16). Absent for frame, band and logo,
   * which never pay for (or fail on) the detector.
   */
  pieces?: OverlayPiece[];
  cuts?: Buffer[];
}

/** Each piece cut out of the design, in order: what split mode composites. */
export function cutPieces(buffer: Buffer, pieces: OverlayPiece[]): Promise<Buffer[]> {
  return Promise.all(
    pieces.map((p) =>
      sharp(buffer)
        .extract({ left: p.x, top: p.y, width: p.width, height: p.height })
        .png({ compressionLevel: 1 })
        .toBuffer()
    )
  );
}

/**
 * Split only: a design bigger than this many pixels is refused before it is
 * decoded for its pieces (the panel's request decodes it in a function, and
 * a mostly transparent 16k × 16k PNG fits the 10 MB upload limit). Frame,
 * band and logo keep sharp's own limit, as before split existed: a frame
 * drawn at camera size (45 to 60 MP) must keep working (review, 2026-12-16).
 */
const MAX_SPLIT_PNG_PIXELS = 100_000_000;

/**
 * The pieces of a design, from its bytes. The ONE reader for the renderer and
 * the owner's preview (overlay-png route), so both always agree.
 */
export async function overlayPieces(buffer: Buffer, width: number, height: number): Promise<OverlayPiece[]> {
  const w = Math.max(1, Math.round(width / PIECES_GRID));
  const h = Math.max(1, Math.round(height / PIECES_GRID));
  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .extractChannel(3)
    .resize(w, h, { fit: "fill", kernel: "cubic" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 || data.length !== info.width * info.height) {
    throw new Error("overlayPieces: unexpected alpha shape");
  }
  return findOverlayPieces(new Uint8Array(data), info.width, info.height, width, height);
}

/**
 * The overlay image cannot be used at all: gone from storage, too big, or not
 * an image sharp can read. Unlike a storage blip this will not fix itself, so
 * the job gives up on the look (run.ts) instead of retrying forever.
 */
export class OverlayPngUnusable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OverlayPngUnusable";
  }
}

/**
 * Read an overlay PNG once per job run and NORMALIZE it to 4-channel sRGB
 * with alpha. A grayscale PNG decodes to 2 channels, and the per-photo
 * opacity step (a 4-value linear) refuses it ("Band expansion using linear is
 * unsupported"), so every photo would fail on a monochrome logo. Its real
 * size wins over the stored one.
 */
export async function loadOverlayPng(
  key: string,
  opts: { pieces?: boolean; cuts?: boolean } = {}
): Promise<LoadedPng> {
  // Size first, by a typed answer (null = no such object), never by matching
  // an error's wording. Any other failure is a storage blip: thrown, retried.
  const size = await getObjectSize(key);
  if (size === null) throw new OverlayPngUnusable(`overlay image ${key} is missing`);
  if (size > MAX_PNG_BYTES) throw new OverlayPngUnusable(`overlay image ${key} is too large (${size} bytes)`);
  let raw: Buffer;
  try {
    raw = await getObjectBuffer(key);
  } catch (err) {
    // Deleted between the size check and the read.
    if (isR2NotFound(err)) throw new OverlayPngUnusable(`overlay image ${key} is missing`);
    throw err;
  }
  try {
    const buffer = await sharp(raw, opts.pieces ? { limitInputPixels: MAX_SPLIT_PNG_PIXELS } : {})
      .toColourspace("srgb")
      .ensureAlpha()
      .png()
      .toBuffer();
    const meta = await sharp(buffer).metadata();
    if (!meta.width || !meta.height || meta.channels !== 4) throw new Error("unexpected shape");
    const loaded: LoadedPng = { buffer, width: meta.width, height: meta.height };
    if (opts.pieces) {
      loaded.pieces = await overlayPieces(buffer, meta.width, meta.height);
      // No visible ink means split would draw nothing and mark every photo
      // framed: refuse it like any unusable design (review, 2026-12-16).
      if (loaded.pieces.length === 0) throw new Error("no visible pieces");
      if (opts.cuts !== false) loaded.cuts = await cutPieces(buffer, loaded.pieces);
    }
    return loaded;
  } catch (err) {
    throw new OverlayPngUnusable(
      `overlay image ${key} cannot be read: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * The overlay, sized to its placement, cut to the part that falls inside the
 * photo, with its alpha scaled by the opacity. Returns null when nothing of it
 * lands on the photo.
 */
export async function prepareOverlay(
  png: LoadedPng,
  p: OverlayLayer,
  photoWidth: number,
  photoHeight: number,
  opacityPct: number
): Promise<{ input: Buffer; left: number; top: number } | null> {
  const W = Math.max(1, Math.round(p.width));
  const H = Math.max(1, Math.round(p.height));
  const L = Math.round(p.left);
  const T = Math.round(p.top);
  const x0 = Math.max(0, L);
  const y0 = Math.max(0, T);
  const x1 = Math.min(photoWidth, L + W);
  const y1 = Math.min(photoHeight, T + H);
  if (x1 <= x0 || y1 <= y0) return null;

  // One sharp pipeline, no raw pixels in JavaScript: a full frame at 45 MP is
  // 180 MB as RGBA, and two renders run side by side. Opacity scales only the
  // alpha channel (proved by a 4x4 probe: alpha 255 -> 127 at 0.5).
  // A split piece starts from its own cut (made once, at load); a layer with
  // a crop but no cut is cut here, so the geometry is never ignored.
  const cut = p.piece !== undefined ? png.cuts?.[p.piece] : undefined;
  let layer = sharp(cut ?? png.buffer).ensureAlpha();
  if (p.crop && !cut) {
    layer = sharp(
      await layer
        .extract({ left: p.crop.x, top: p.crop.y, width: p.crop.width, height: p.crop.height })
        .png({ compressionLevel: 1 })
        .toBuffer()
    );
  }
  layer = layer
    .resize(W, H, { fit: "fill" })
    .extract({ left: x0 - L, top: y0 - T, width: x1 - x0, height: y1 - y0 });
  if (opacityPct < 100) layer = layer.linear([1, 1, 1, opacityPct / 100], [0, 0, 0, 0]);
  const input = await layer.png({ compressionLevel: 1 }).toBuffer();
  return { input, left: x0, top: y0 };
}

/** The upright size of an image, honoring its EXIF orientation. */
async function uprightSize(buf: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(buf, { failOn: "none" }).metadata();
  if (!meta.width || !meta.height) throw new Error("image has no size");
  const turned = !!meta.orientation && meta.orientation >= 5;
  return turned
    ? { width: meta.height, height: meta.width }
    : { width: meta.width, height: meta.height };
}

/** Compose the overlay onto one image buffer and encode the full-size JPEG. */
export async function composeBranded(
  source: Buffer,
  settings: OverlaySettings,
  pngs: { main: LoadedPng; portrait?: LoadedPng | null }
): Promise<{ jpeg: Buffer; width: number; height: number }> {
  const { width, height } = await uprightSize(source);
  const layers = overlayLayers({
    mode: settings.mode,
    anchor: settings.anchor,
    sizePct: settings.sizePct,
    marginPct: settings.marginPct,
    photoWidth: width,
    photoHeight: height,
    png: pngs.main,
    portraitPng: pngs.portrait ?? null,
    pieces: pngs.main.pieces ?? null,
    portraitPieces: pngs.portrait?.pieces ?? null,
  });
  const drawn = [];
  for (const l of layers) {
    const png = l.source === "portrait" && pngs.portrait ? pngs.portrait : pngs.main;
    const prepared = await prepareOverlay(png, l, width, height, settings.opacityPct);
    if (prepared) drawn.push({ ...prepared, blend: "over" as const });
  }

  // .rotate() bakes the EXIF orientation in (and the output carries no EXIF,
  // so no GPS on a guest copy); composite runs on the upright image.
  let pipeline = sharp(source, { failOn: "none" }).rotate();
  if (drawn.length) pipeline = pipeline.composite(drawn);
  const jpeg = await pipeline.jpeg({ quality: FULL_QUALITY, chromaSubsampling: "4:4:4" }).toBuffer();
  return { jpeg, width, height };
}

export interface RenderResult {
  /** True when the original could not be decoded and the 800px rendition stood in. */
  fromThumbnail: boolean;
  bytes: number;
}

/**
 * Render and store all three branded sizes for one photo. Writes ONLY under
 * `branded/<hash>/`; the caller records the hash on the row afterwards, so a
 * row never claims a copy that is not in R2.
 */
export async function renderBrandedPhoto(args: {
  eventId: string;
  imageId: string;
  r2Key: string;
  hash: string;
  settings: OverlaySettings;
  pngs: { main: LoadedPng; portrait?: LoadedPng | null };
}): Promise<RenderResult> {
  const { eventId, imageId, r2Key, hash, settings, pngs } = args;

  let fromThumbnail = false;
  let composed: { jpeg: Buffer };
  try {
    composed = await composeBranded(await getObjectBuffer(r2Key), settings, pngs);
  } catch (err) {
    // A format sharp cannot read (HEIC, some RAW) or a damaged original: the
    // 800px JPEG rendition is the best picture that exists of it.
    if (!isUndecodableImageError(err)) throw err;
    fromThumbnail = true;
    composed = await composeBranded(
      await getObjectBuffer(getThumbnailKey(r2Key, "thumb-lg")),
      settings,
      pngs
    );
  }

  const grid = await Promise.all(
    GRID_SIZES.map(async (g) => ({
      size: g.size,
      buf: await sharp(composed.jpeg)
        .resize(g.width, undefined, { withoutEnlargement: true })
        .jpeg({ quality: g.quality, mozjpeg: true })
        .toBuffer(),
    }))
  );

  await Promise.all([
    uploadToR2(brandedKey(eventId, hash, "full", imageId), composed.jpeg, "image/jpeg"),
    ...grid.map((g) => uploadToR2(brandedKey(eventId, hash, g.size, imageId), g.buf, "image/jpeg")),
  ]);

  return {
    fromThumbnail,
    bytes: composed.jpeg.length + grid.reduce((n, g) => n + g.buf.length, 0),
  };
}
