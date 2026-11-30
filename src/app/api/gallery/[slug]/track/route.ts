import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { logActivity, type ActivityAction } from "@/lib/analytics/log";
import { resolveShareImageScope, shareScopeIdFilter } from "@/lib/gallery/share-scope";
import { ownedImageIds } from "@/lib/auth/ownership";

/** Actions trackable from the client (subset of ActivityAction). */
const TRACKABLE: ActivityAction[] = ["image_download", "image_view"];

/**
 * POST /api/gallery/[slug]/track — Log client-side engagement events.
 *
 * Used for individual image downloads and image views that happen entirely
 * client-side (presigned R2 URLs). Always returns 204 — never fails.
 *
 * Body: { action: string, imageId?: string, shareId?: string }
 *
 * The share is the one the SLUG names, never the body's shareId, and an
 * imageId is logged only when it is a photo this share shows and its owner
 * owns: the log feeds the photographer's engagement view, so anyone holding a
 * link could otherwise plant other accounts' (or made-up) ids in it (pilot
 * sweep, 2026-11-29). The body's shareId is accepted and ignored.
 */
async function showsInEvent(
  supabase: ReturnType<typeof createServiceClient>,
  eventId: string,
  imageId: string
): Promise<boolean> {
  const { data: own } = await supabase
    .from("images")
    .select("id")
    .eq("id", imageId)
    .eq("event_id", eventId)
    .maybeSingle();
  if (own) return true;
  const { data: linked } = await supabase
    .from("section_images")
    .select("image_id, sections!inner(event_id)")
    .eq("image_id", imageId)
    .eq("sections.event_id", eventId)
    .limit(1);
  return (linked ?? []).length > 0;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;
    const body = await request.json();
    const { action, imageId } = body as {
      action: string;
      imageId?: string;
      shareId?: string;
    };

    if (!action || !TRACKABLE.includes(action as ActivityAction)) {
      return new Response(null, { status: 204 });
    }

    const supabase = createServiceClient();

    // Resolve slug → share → event → photographer
    const { data: share } = await supabase
      .from("shares")
      .select("id, event_id, share_type, image_ids")
      .eq("slug", slug)
      .eq("is_active", true)
      .single();

    if (!share) return new Response(null, { status: 204 });

    const { data: event } = await supabase
      .from("events")
      .select("user_id")
      .eq("id", share.event_id)
      .single();

    if (!event?.user_id) return new Response(null, { status: 204 });

    let loggedImageId: string | null = null;
    if (imageId) {
      if (typeof imageId !== "string") return new Response(null, { status: 204 });
      const scope = resolveShareImageScope(share);
      if (scope.kind === "none") return new Response(null, { status: 204 });
      const allowed = shareScopeIdFilter(scope);
      if (allowed && !allowed.has(imageId)) return new Response(null, { status: 204 });
      const owned = await ownedImageIds(supabase, event.user_id, [imageId]);
      if (!owned.has(imageId)) return new Response(null, { status: 204 });
      // A full share shows its event's photos and the photos linked into its
      // sections from the owner's other events (the TDP Website gallery), and
      // nothing else the owner owns.
      if (!allowed && !(await showsInEvent(supabase, share.event_id, imageId))) {
        return new Response(null, { status: 204 });
      }
      loggedImageId = imageId;
    }

    logActivity({
      userId: event.user_id,
      action: action as ActivityAction,
      eventId: share.event_id,
      shareId: share.id,
      imageId: loggedImageId,
    });

    return new Response(null, { status: 204 });
  } catch {
    // Tracking must never break client UX
    return new Response(null, { status: 204 });
  }
}
