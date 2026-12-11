import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/events/[eventId]/emails/[sendId]
 * The archived copy of one gallery email, exactly as it was sent (the
 * guest-list token already redacted at send time), for "See the email they
 * got" in the sharing history. Owner only: the service client bypasses RLS, so
 * both the user and the event are filtered here.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ eventId: string; sendId: string }> }
) {
  const { user, supabase, error: authError } = await getAuthUser();
  if (authError) return authError;
  const { eventId, sendId } = await params;
  if (!UUID_RE.test(eventId) || !UUID_RE.test(sendId)) {
    return NextResponse.json({ error: "Email not found" }, { status: 404 });
  }

  const { data, error } = await supabase
    .from("email_sends")
    .select("subject, body_html, sent_at")
    .eq("id", sendId)
    .eq("event_id", eventId)
    .eq("user_id", user!.id)
    .maybeSingle();
  if (error) {
    return NextResponse.json({ error: "Could not load the email; try again" }, { status: 503 });
  }
  if (!data) return NextResponse.json({ error: "Email not found" }, { status: 404 });

  return NextResponse.json(
    { subject: data.subject, bodyHtml: data.body_html, sentAt: data.sent_at },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}
