import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { reportSystemError } from "@/lib/monitoring/report";
import { liveOverlay, overlayFailedMarker } from "@/lib/overlay/state";
import { overlayProgress } from "@/lib/overlay/run";
import { requestOverlayRender } from "@/lib/overlay/request";
import { getObjectSize } from "@/lib/r2/client";

/**
 * GET /api/events/[eventId]/overlay-status
 *
 * The Design > Overlay progress line: how many of the gallery's photos have a
 * copy of the current look, how many guests cannot see yet, how many could
 * not be framed, and whether the overlay image itself is unusable (`broken`:
 * not this gallery's; `pngMissing`: gone from storage). Asks the render job to
 * catch up when photos are still owed a copy (debounced, so polling is cheap).
 *
 * POST { retry: true } clears the "could not be framed" marks for the current
 * look and asks the job to try those photos again.
 */
export async function GET(
  _request: NextRequest,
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
    // Service client: the ownership filter is the gate.
    const { data: event, error } = await supabase
      .from("events")
      .select("id, settings")
      .eq("id", eventId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) throw error;
    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    const live = liveOverlay(eventId, event.settings);
    if (!live) return NextResponse.json({ live: false });

    const progress = await overlayProgress(supabase, eventId, live.hash);
    const png = live.settings.png;
    const pngMissing = !live.broken && !!png && (await getObjectSize(png.key)) === null;
    const owed = progress.total - progress.current - progress.failed;
    if (owed > 0 && !live.broken && !pngMissing) requestOverlayRender(eventId);
    return NextResponse.json({
      live: true,
      ...progress,
      ...(live.broken ? { broken: true } : {}),
      ...(pngMissing ? { pngMissing: true } : {}),
    });
  } catch (error) {
    await reportSystemError("overlay.status", error, { eventId: eventIdForReport });
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}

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
    const body = (await request.json().catch(() => null)) as { retry?: unknown } | null;
    if (body?.retry !== true) {
      return NextResponse.json({ error: "Nothing to do" }, { status: 400 });
    }
    // Service client: the ownership filter is the gate.
    const { data: event, error } = await supabase
      .from("events")
      .select("id, settings")
      .eq("id", eventId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) throw error;
    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }
    const live = liveOverlay(eventId, event.settings);
    if (!live || live.broken) return NextResponse.json({ cleared: 0 });

    const { count, error: upErr } = await supabase
      .from("images")
      .update({ overlay_hash: null }, { count: "exact" })
      .eq("event_id", eventId)
      .eq("overlay_hash", overlayFailedMarker(live.hash));
    if (upErr) throw upErr;
    if ((count ?? 0) > 0) requestOverlayRender(eventId);
    return NextResponse.json({ cleared: count ?? 0 });
  } catch (error) {
    await reportSystemError("overlay.retry", error, { eventId: eventIdForReport });
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}
