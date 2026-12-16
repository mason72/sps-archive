import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { reportSystemError } from "@/lib/monitoring/report";
import { liveOverlay } from "@/lib/overlay/state";
import { overlayProgress } from "@/lib/overlay/run";
import { requestOverlayRender } from "@/lib/overlay/request";

/**
 * GET /api/events/[eventId]/overlay-status
 *
 * The Design > Overlay progress line: how many of the gallery's photos have a
 * copy of the current look, and how many guests cannot see yet. Asks the
 * render job to catch up when it is behind (debounced, so polling is cheap).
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
    if (progress.current < progress.total) requestOverlayRender(eventId);
    return NextResponse.json({ live: true, ...progress });
  } catch (error) {
    await reportSystemError("overlay.status", error, { eventId: eventIdForReport });
    return NextResponse.json({ error: "Failed" }, { status: 500 });
  }
}
