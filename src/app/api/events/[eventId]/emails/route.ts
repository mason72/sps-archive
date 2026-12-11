import { NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";

interface DeliveryRow {
  send_id: string;
  email: string;
  status: string;
  status_at: string;
  detail: string | null;
}


/**
 * GET /api/events/[eventId]/emails
 * List all email sends for an event, newest first, each with its
 * per-recipient delivery status (`deliveries`).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ eventId: string }> }
) {
  try {
    const { user, supabase, error: authError } = await getAuthUser();
    if (authError) return authError;

    const { eventId } = await params;

    // Verify event ownership
    const { data: event } = await supabase
      .from("events")
      .select("id")
      .eq("id", eventId)
      .eq("user_id", user!.id)
      .single();

    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    const { data: rawSends, error } = await supabase
      .from("email_sends")
      .select("id, subject, recipients, status, sent_at")
      .eq("event_id", eventId)
      .eq("user_id", user!.id)
      .order("sent_at", { ascending: false });

    if (error) throw error;

    // Per-recipient delivery rows exist for sends since migration 108
    // (2026-12-11). Older sends show their recipients as plain "Sent".
    const sendIds = (rawSends || []).map((s) => s.id as string);
    const deliveriesBySend = new Map<string, DeliveryRow[]>();
    for (let i = 0; i < sendIds.length; i += 100) {
      const { data: rows, error: deliveriesError } = await supabase
        .from("email_send_recipients")
        .select("send_id, email, status, status_at, detail")
        .in("send_id", sendIds.slice(i, i + 100))
        .eq("user_id", user!.id)
        .order("created_at", { ascending: true });
      if (deliveriesError) throw deliveriesError;
      for (const r of rows ?? []) {
        const list = deliveriesBySend.get(r.send_id) ?? [];
        list.push(r);
        deliveriesBySend.set(r.send_id, list);
      }
    }

    const sends = (rawSends || []).map((s) => {
      let recipients: string[] = [];
      try {
        recipients =
          typeof s.recipients === "string"
            ? JSON.parse(s.recipients as string)
            : (s.recipients as string[]) || [];
      } catch {
        recipients = [];
      }
      if (!Array.isArray(recipients)) recipients = [];

      const rows = deliveriesBySend.get(s.id as string);
      const deliveries = rows
        ? rows.map((r) => ({
            email: r.email,
            status: r.status,
            statusAt: r.status_at,
            detail: r.detail,
          }))
        : // A send from before per-recipient rows: "Sent", unless the whole
          // send failed at the time, which must not read as reached.
          recipients.map((email) => ({
            email,
            status: s.status === "failed" ? "failed" : "legacy",
            statusAt: s.sent_at,
            detail: null,
          }));

      return {
        id: s.id,
        subject: s.subject,
        recipients,
        deliveries,
        status: s.status,
        sentAt: s.sent_at,
      };
    });

    return NextResponse.json({ sends });
  } catch (error) {
    console.error("List email sends error:", error);
    return NextResponse.json(
      { error: "Failed to load email history" },
      { status: 500 }
    );
  }
}
