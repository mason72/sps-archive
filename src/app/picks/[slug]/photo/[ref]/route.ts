import { NextRequest } from "next/server";
import sharp from "sharp";
import { createServiceClient } from "@/lib/supabase/server";
import { getObjectBuffer } from "@/lib/r2/client";
import { reportSystemError } from "@/lib/monitoring/report";
import { checkAuthRateLimit, clientIp } from "@/lib/security/rate-limit";
import { loadPickPhotos, photoRef } from "@/lib/picks/resolve";
import { noPicture, pictureResponse } from "@/lib/picks/response";

/**
 * GET /picks/[slug]/photo/[ref]?s=md|lg|xl: one photo of a picks link.
 *
 * The bytes pass through here instead of a signed storage URL because the
 * storage address contains the filename, and filenames name guests and clients.
 * The full-screen size is drawn fresh (2,000 px, metadata dropped); the
 * original itself is never handed out.
 */
export const runtime = "nodejs";
export const maxDuration = 30;

const FULL_EDGE = 2000;
const MAX_ORIGINAL_BYTES = 80 * 1024 * 1024;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string; ref: string }> }
) {
  const { slug, ref } = await params;
  // Exactly these addresses. The CDN keys on the whole query, so an ignored
  // extra parameter would let anyone skip the cache and force a new drawing.
  const size = /^\?s=(md|lg|xl)$/.exec(request.nextUrl.search)?.[1];
  if (!size || !/^[0-9a-f]{20}$/.test(ref)) return noPicture(404);
  try {
    const supabase = createServiceClient();
    const { data: pick, error } = await supabase
      .from("picks")
      .select("id, user_id, image_ids")
      .eq("slug", slug)
      .eq("is_active", true)
      .maybeSingle();
    if (error) throw error;
    const imageId = pick?.image_ids.find((id) => photoRef(pick.id, id) === ref);
    if (!pick || !imageId) return noPicture(404);
    const [photo] = await loadPickPhotos(supabase, pick.user_id, [imageId]);
    if (!photo) return noPicture(404);

    if (size === "xl" && photo.full) {
      if (!(await checkAuthRateLimit(supabase, "picks-photo", slug, clientIp(request)))) return noPicture(429);
      const drawn = await fullScreen(photo.full);
      if (drawn) return pictureResponse(drawn);
    }
    return pictureResponse(await getObjectBuffer(size === "md" ? photo.md : photo.lg));
  } catch (error) {
    await reportSystemError("picks.photo", error, { slug });
    return noPicture(500);
  }
}

/** Null when the original is too big or unreadable: the caller serves the 800 px copy. */
async function fullScreen(key: string): Promise<Buffer | null> {
  try {
    return await sharp(await getObjectBuffer(key, MAX_ORIGINAL_BYTES))
      .rotate()
      .resize(FULL_EDGE, FULL_EDGE, { fit: "inside", withoutEnlargement: true })
      .toColourspace("srgb")
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
  } catch (error) {
    console.warn("picks: full-screen render failed, serving the 800px copy", error);
    return null;
  }
}
