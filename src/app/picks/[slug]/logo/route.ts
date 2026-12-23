import sharp from "sharp";
import { getObjectBuffer } from "@/lib/r2/client";
import { reportSystemError } from "@/lib/monitoring/report";
import { loadPublicPicks } from "@/lib/picks/public";
import { noPicture, pictureResponse } from "@/lib/picks/response";

/** GET /picks/[slug]/logo: the owner's logo, without the storage address that names their account. */
export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (new URL(request.url).search) return noPicture(404);
  try {
    const picks = await loadPublicPicks(slug);
    if (!picks?.logoKey) return noPicture(404);
    // Redrawn as a PNG: an uploaded SVG must never run as a page on this domain.
    const png = await sharp(await getObjectBuffer(picks.logoKey, 10 * 1024 * 1024), { density: 200 })
      .resize(600, 240, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
    return pictureResponse(png, "image/png");
  } catch (error) {
    await reportSystemError("picks.logo", error, { slug });
    return noPicture(500);
  }
}
