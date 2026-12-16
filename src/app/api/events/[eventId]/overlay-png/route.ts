import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { getPresignedUploadUrl, getPresignedDownloadUrl } from "@/lib/r2/client";
import { reportSystemError } from "@/lib/monitoring/report";
import { loadOverlayPng, OverlayPngUnusable } from "@/lib/overlay/render";
import {
  OVERLAY_EXTENSIONS,
  OVERLAY_MAX_BYTES,
  overlayPngKey,
  pinnedOverlayKey,
} from "@/lib/overlay/settings";

/**
 * POST /api/events/[eventId]/overlay-png
 *
 * Presigned PUT for the gallery's overlay PNG (Design > Overlay), main or
 * vertical. A branding asset, like the cover logo: no images row, no
 * thumbnails. Every upload is a new versioned key, so replacing the PNG always
 * changes the render hash and re-renders every photo.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ eventId: string }> }
) {
  let eventIdForReport: string | undefined;
  try {
    const { eventId } = await params;
    eventIdForReport = eventId;
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    // Service client: the ownership filter is the gate (lessons #2/#14).
    const { data: event } = await supabase
      .from("events")
      .select("id")
      .eq("id", eventId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    const { fileType, fileSize } = await request.json();
    const ext = OVERLAY_EXTENSIONS[fileType as string];
    if (!ext) {
      return NextResponse.json(
        { error: "The overlay must be a PNG or WebP with transparency" },
        { status: 400 }
      );
    }
    if (typeof fileSize !== "number" || fileSize <= 0 || fileSize > OVERLAY_MAX_BYTES) {
      return NextResponse.json({ error: "The overlay must be under 10 MB" }, { status: 400 });
    }

    const key = overlayPngKey(eventId, ext, Date.now().toString(36));
    const uploadUrl = await getPresignedUploadUrl(key, fileType);
    return NextResponse.json({ uploadUrl, key });
  } catch (error) {
    await reportSystemError("overlay-png.presign", error, { eventId: eventIdForReport });
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}

/**
 * GET /api/events/[eventId]/overlay-png?key=…
 *
 * A view URL for a saved overlay PNG, for the Design panel preview. The key is
 * pinned to this event's branding folder, or this would presign any key in the
 * bucket for any signed-in user.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ eventId: string }> }
) {
  let eventIdForReport: string | undefined;
  try {
    const { eventId } = await params;
    eventIdForReport = eventId;
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { data: event } = await supabase
      .from("events")
      .select("id")
      .eq("id", eventId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }
    const key = pinnedOverlayKey(eventId, request.nextUrl.searchParams.get("key"));
    if (!key) {
      return NextResponse.json({ error: "Invalid key" }, { status: 400 });
    }
    const url = await getPresignedDownloadUrl(key, 3600);
    if (request.nextUrl.searchParams.get("pieces") !== "1") {
      return NextResponse.json({ url });
    }
    // Split mode's preview: the pieces from the renderer's own loader, so the
    // preview cuts the design exactly where the photos will.
    // The design's REAL size travels with its pieces: the pieces are in real
    // pixels, and the stored size is only what the browser reported at upload.
    // A failure keeps the URL (the panel still shows the image) and says why.
    try {
      const png = await loadOverlayPng(key, { pieces: true, cuts: false });
      return NextResponse.json({ url, pieces: png.pieces, width: png.width, height: png.height });
    } catch (err) {
      if (err instanceof OverlayPngUnusable) {
        return NextResponse.json({ url, pieces: null, piecesError: "unreadable" });
      }
      await reportSystemError("overlay-png.pieces", err, { eventId });
      return NextResponse.json({ url, pieces: null, piecesError: "retry" });
    }
  } catch (error) {
    await reportSystemError("overlay-png.view", error, { eventId: eventIdForReport });
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}
