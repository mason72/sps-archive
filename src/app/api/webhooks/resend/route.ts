import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { reportSystemError } from "@/lib/monitoring/report";
import {
  UNDELIVERED,
  deliveryIdFromTags,
  isDeliveryStatus,
  nextStatus,
  statusFromEventType,
  undeliveredDetail,
} from "@/lib/email/deliveries";
import { verifyResendSignature } from "@/lib/email/resend-signature";
import { sendBounceAlert } from "@/lib/email/bounce-alert";

export const runtime = "nodejs";

/**
 * POST /api/webhooks/resend — delivery events for gallery emails (2026-12-11).
 *
 * Public in proxy.ts; the Svix signature (RESEND_WEBHOOK_SECRET) is the gate.
 * The Resend account is SHARED with the other TDP apps, so most events here
 * are not ours: an event counts only when it carries our `pt_delivery` tag or
 * a Resend id we stored. Everything else is acknowledged with 200 and no
 * write, because a non-2xx makes Resend retry it for a day.
 *
 * Answers: 503 when the secret is unset (Resend retries, nothing is lost while
 * it is being configured), 401 on a bad signature, 500 on a database error
 * (retry), 409 when the row changed under us (retry re-reads it), else 200.
 */
export async function POST(request: NextRequest) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const raw = await request.text();
  const ok = verifyResendSignature({
    secret,
    id: request.headers.get("svix-id"),
    timestamp: request.headers.get("svix-timestamp"),
    signature: request.headers.get("svix-signature"),
    body: raw,
  });
  if (!ok) return NextResponse.json({ error: "bad_signature" }, { status: 401 });

  let event: { type?: unknown; created_at?: unknown; data?: Record<string, unknown> };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ignored: "not_json" });
  }

  const incoming = statusFromEventType(event.type);
  if (!incoming) return NextResponse.json({ ignored: "event_type" });

  const data = event.data ?? {};
  const deliveryId = deliveryIdFromTags(data.tags);
  const resendId = typeof data.email_id === "string" ? data.email_id : null;
  if (!deliveryId && !resendId) return NextResponse.json({ ignored: "not_ours" });

  const db = createServiceClient();
  const lookup = db.from("email_send_recipients").select("id, send_id, user_id, email, status, resend_id, alerted_at");
  const { data: row, error: readError } = deliveryId
    ? await lookup.eq("id", deliveryId).maybeSingle()
    : await lookup.eq("resend_id", resendId!).maybeSingle();
  if (readError) {
    void reportSystemError("webhooks/resend:read", readError);
    return NextResponse.json({ error: "read_failed" }, { status: 500 });
  }
  // Untagged and unknown: another app's email. Tagged and unknown: the send
  // row was removed (its account was deleted); nothing to update either way.
  if (!row) return NextResponse.json({ ignored: "not_ours" });

  const current = isDeliveryStatus(row.status) ? row.status : "sending";
  const next = nextStatus(current, incoming);
  const patch: Record<string, unknown> = {};
  if (!row.resend_id && resendId) patch.resend_id = resendId;
  let detail: string | null = null;
  if (next) {
    patch.status = next;
    const at = typeof event.created_at === "string" && !Number.isNaN(Date.parse(event.created_at)) ? event.created_at : null;
    patch.status_at = at ?? new Date().toISOString();
    if (UNDELIVERED.has(next) || next === "complained") {
      detail = undeliveredDetail(data);
      if (detail) patch.detail = detail;
    }
    // The alert is claimed IN the same conditional write as the status, so
    // exactly one call both moves the row and owns the alert.
    if (UNDELIVERED.has(next) && !row.alerted_at) patch.alerted_at = new Date().toISOString();
  }
  if (Object.keys(patch).length === 0) return NextResponse.json({ ok: true, unchanged: true });

  // Conditional on the status we read: two events racing cannot both win,
  // and the loser's retry re-reads and re-decides.
  const { data: updated, error: updateError } = await db
    .from("email_send_recipients")
    .update(patch)
    .eq("id", row.id)
    .eq("status", row.status)
    .select("id");
  if (updateError) {
    void reportSystemError("webhooks/resend:update", updateError);
    return NextResponse.json({ error: "update_failed" }, { status: 500 });
  }
  if (!updated || updated.length === 0) return NextResponse.json({ error: "changed" }, { status: 409 });

  // Any event about one of its emails proves Resend took the send, so a send
  // left "sending" by a timeout becomes "sent" (gallery status counts only
  // "sent"). Conditional, so it never touches a settled send.
  const { error: sendError } = await db
    .from("email_sends")
    .update({ status: "sent" })
    .eq("id", row.send_id)
    .eq("user_id", row.user_id)
    .eq("status", "sending");
  if (sendError) void reportSystemError("webhooks/resend:send-status", sendError);

  if (patch.alerted_at) await sendBounceAlert(db, row, next!, detail);

  return NextResponse.json({ ok: true, status: next ?? current });
}
