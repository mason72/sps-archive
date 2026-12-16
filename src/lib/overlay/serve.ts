/**
 * What a GUEST gets for each photo while a gallery's overlay is live: the ONE
 * rule for the gallery payload, the owner's preview (which shows what guests
 * see), single downloads and the ZIP. Fail closed: a photo with no branded
 * copy yet is held back, never served clean by accident.
 *
 * | overlay | photo                         | guest gets                        |
 * |---------|-------------------------------|-----------------------------------|
 * | off     | any                           | the photo as it is ("plain")      |
 * | live    | video                         | as it is: videos are not framed   |
 * | live    | has a branded copy (any hash) | that copy, the newest it has      |
 * | live    | no branded copy               | nothing yet ("withheld")          |
 * | live    | job gave up on this look      | its previous copy, else nothing   |
 * | broken  | has a copy / none             | that copy / nothing               |
 *
 * "Any hash" is deliberate: after a settings change a guest keeps the previous
 * look until the new copy lands, instead of the photo vanishing mid-visit.
 * The owner's own downloads from the editor stay originals (selectOwnerImages
 * does not come through here).
 */
import { getDisplayKey, getThumbnailKey, getWithheldDisplayKey } from "@/lib/r2/client";
import {
  brandedFilename,
  brandedKey,
  isOverlayHash,
  type LiveOverlay,
} from "./state";

export type OverlayServe =
  | { kind: "plain" }
  | { kind: "branded"; hash: string }
  | { kind: "withheld" };

interface PhotoRow {
  media_type?: string | null;
  overlay_hash?: string | null;
  /** The look the render job gave up on for this photo (migration 110). */
  overlay_failed_hash?: string | null;
}

export function overlayServeFor(live: LiveOverlay | null, row: PhotoRow): OverlayServe {
  if (!live) return { kind: "plain" };
  if (row.media_type === "video") return { kind: "plain" };
  return isOverlayHash(row.overlay_hash)
    ? { kind: "branded", hash: row.overlay_hash }
    : { kind: "withheld" };
}

/**
 * True when some photo lacks a copy of the CURRENT look and the job could
 * still make one: the render job has work. A photo the job gave up on for
 * this look (overlay_failed_hash), and a broken overlay, are not work, so a gallery that is visited
 * often cannot keep re-firing a job that will only fail again.
 */
export function overlayNeedsRender(live: LiveOverlay | null, rows: PhotoRow[]): boolean {
  if (!live || live.broken) return false;
  return rows.some(
    (r) =>
      r.media_type !== "video" &&
      r.overlay_hash !== live.hash &&
      r.overlay_failed_hash !== live.hash
  );
}

export interface PhotoKeys {
  /** Grid thumbnail, 400 px. */
  md: string;
  /** Grid srcset partner, 800 px. */
  lg: string;
  /** Lightbox. Null = nothing safe to show (a video behind a download PIN). */
  display: string | null;
}

/**
 * The R2 keys a guest's grid and lightbox load. `withheldDisplay` is the
 * per-image download PIN: the lightbox then steps down to 800 px, branded or
 * not (see getWithheldDisplayKey for why).
 */
export function guestPhotoKeys(
  eventId: string,
  image: { id: string; r2_key: string },
  serve: Exclude<OverlayServe, { kind: "withheld" }>,
  withheldDisplay: boolean
): PhotoKeys {
  if (serve.kind === "branded") {
    const lg = brandedKey(eventId, serve.hash, "lg", image.id);
    return {
      md: brandedKey(eventId, serve.hash, "md", image.id),
      lg,
      display: withheldDisplay ? lg : brandedKey(eventId, serve.hash, "full", image.id),
    };
  }
  return {
    md: getThumbnailKey(image.r2_key),
    lg: getThumbnailKey(image.r2_key, "thumb-lg"),
    display: withheldDisplay ? getWithheldDisplayKey(image.r2_key) : getDisplayKey(image.r2_key),
  };
}

/**
 * Turn the photos a guest may download into the files they get: the branded
 * full-size copy (named `<name>.jpg`) when the overlay is live, the original
 * otherwise. Photos with no copy yet are dropped and counted.
 */
export function brandDownloads<
  T extends { id: string; r2_key: string; original_filename: string } & PhotoRow,
>(eventId: string, live: LiveOverlay | null, images: T[]): { images: T[]; withheld: number } {
  if (!live) return { images, withheld: 0 };
  const out: T[] = [];
  let withheld = 0;
  for (const img of images) {
    const serve = overlayServeFor(live, img);
    if (serve.kind === "withheld") {
      withheld++;
      continue;
    }
    if (serve.kind === "plain") {
      out.push(img);
      continue;
    }
    out.push({
      ...img,
      r2_key: brandedKey(eventId, serve.hash, "full", img.id),
      original_filename: brandedFilename(img.original_filename),
    });
  }
  return { images: out, withheld };
}
