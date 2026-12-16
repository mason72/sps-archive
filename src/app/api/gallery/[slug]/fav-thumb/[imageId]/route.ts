import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { getPresignedDownloadUrl, getThumbnailKey } from "@/lib/r2/client";
import { resolveShareImageScope, shareScopeIdFilter } from "@/lib/gallery/share-scope";
import { liveOverlay } from "@/lib/overlay/state";
import { guestPhotoKeys, overlayServeFor } from "@/lib/overlay/serve";

/**
 * GET /api/gallery/[slug]/fav-thumb/[imageId]
 *
 * Durable thumbnail URL for the favorites-digest email's preview strip (same
 * pattern as /cover: emails outlive presigns, so each open 302s to a fresh
 * one). Serves ONLY images that are actually favorited on this share — and
 * that the share's own scope exposes — and dies with the share.
 *
 * The scope check is what makes this route safe to reason about alone. A
 * favorite row is DERIVED state with more than one writer (the guest endpoint
 * and the photographer's "Pick" in /api/images/batch), so "a row exists"
 * cannot be the whole authorization: a pick made outside a selection share's
 * curation would otherwise hand its thumbnail to anyone holding the slug.
 * Guard the reader, because the reader is what serves the pixels.
 *
 * The URL needs only the slug, so it is guest-reachable: with the gallery's
 * overlay live it serves the branded copy, and nothing for a photo that has
 * none yet (lib/overlay/serve.ts, the one rule).
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ slug: string; imageId: string }> }
) {
  try {
    const { slug, imageId } = await params;
    const supabase = createServiceClient();

    const { data: share } = await supabase
      .from("shares")
      .select("id, event_id, expires_at, share_type, image_ids")
      .eq("slug", slug)
      .eq("is_active", true)
      .single();

    if (!share) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      return NextResponse.json({ error: "Expired" }, { status: 410 });
    }

    const allowed = shareScopeIdFilter(resolveShareImageScope(share));
    if (allowed && !allowed.has(imageId)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const { data: favorite } = await supabase
      .from("favorites")
      .select("image_id, images!inner(id, r2_key, event_id, media_type, overlay_hash)")
      .eq("share_id", share.id)
      .eq("image_id", imageId)
      .single();

    const image = favorite?.images as unknown as {
      id: string;
      r2_key: string;
      event_id: string;
      media_type: string | null;
      overlay_hash: string | null;
    } | null;
    if (!image) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // The overlay belongs to the gallery the photo lives in. A failed read
    // throws (500), never "no overlay", which would serve the clean photo.
    const { data: event, error: eventErr } = await supabase
      .from("events")
      .select("settings")
      .eq("id", image.event_id)
      .single();
    if (eventErr) throw eventErr;
    const serve = overlayServeFor(liveOverlay(image.event_id, event.settings), image);
    if (serve.kind === "withheld") {
      return NextResponse.json({ error: "Not ready" }, { status: 404 });
    }
    const key =
      serve.kind === "branded"
        ? guestPhotoKeys(image.event_id, image, serve, false).md
        : getThumbnailKey(image.r2_key, "thumb-md");

    const url = await getPresignedDownloadUrl(key, 3600);

    return NextResponse.redirect(url, {
      status: 302,
      headers: { "Cache-Control": "public, max-age=900" },
    });
  } catch (error) {
    console.error("Favorite thumb error:", error);
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}
