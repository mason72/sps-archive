import type { createServiceClient } from "@/lib/supabase/server";
import { renderEmailShell } from "@/lib/email/shell";
import { reportSystemError } from "@/lib/monitoring/report";
import { alertRecipient, deliveryLabel, type DeliveryStatus } from "@/lib/email/deliveries";

type Db = ReturnType<typeof createServiceClient>;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The body of the "your gallery email didn't arrive" note. Pure, for tests. */
export function buildBounceAlertBody(input: {
  recipient: string;
  eventName: string | null;
  status: DeliveryStatus;
  detail: string | null;
}): string {
  const what = input.eventName ? `the <strong>${escapeHtml(input.eventName)}</strong> gallery` : "a gallery";
  const why =
    input.status === "suppressed"
      ? "Our email service has this address on its do-not-send list, usually because it bounced before."
      : "Most of the time that means a typo in the address.";
  return `<p style="font-size:18px;font-weight:600;margin:0 0 12px;">An email didn't arrive</p>
<p>Your email with ${what} did not reach <strong>${escapeHtml(input.recipient)}</strong> (${escapeHtml(
    deliveryLabel(input.status).toLowerCase()
  )}).</p>
${input.detail ? `<p style="color:#78716c;font-size:13px;">The receiving server said: ${escapeHtml(input.detail)}</p>` : ""}
<p>${why} Check the address and send it again from the Share page.</p>
{gallery_button}`;
}

/**
 * Tell the gallery's owner (at their "alerts go to" address, else their
 * sign-in email) that one recipient did not get their email. Called
 * by the Resend webhook only after it has CLAIMED the row's `alerted_at`, so
 * each failed delivery alerts at most once. Never throws: a failed alert is
 * reported, and the delivery status itself is already stored.
 */
export async function sendBounceAlert(
  db: Db,
  row: { send_id: string; user_id: string; email: string },
  status: DeliveryStatus,
  detail: string | null
): Promise<void> {
  try {
    const resendKey = process.env.RESEND_API_KEY;
    if (!resendKey) return;
    // Production host pinned as the fallback: an alert must never carry a
    // localhost link (ship-discipline, "any link in anything you SEND").
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://app.pixeltrunk.com").replace(/\/$/, "");

    const { data: send, error: sendError } = await db
      .from("email_sends")
      .select("event_id, subject")
      .eq("id", row.send_id)
      .eq("user_id", row.user_id)
      .maybeSingle();
    if (sendError) throw sendError;

    let eventName: string | null = null;
    if (send?.event_id) {
      const { data: event } = await db
        .from("events")
        .select("name")
        .eq("id", send.event_id)
        .eq("user_id", row.user_id)
        .maybeSingle();
      eventName = event?.name ?? null;
    }

    // The account's "alerts go to" address (migration 111) wins; blank or
    // unreadable falls back to the sign-in email, the old behavior, so a
    // failed profile read never drops the alert.
    const { data: profile, error: profileError } = await db
      .from("user_profiles")
      .select("alert_email")
      .eq("user_id", row.user_id)
      .maybeSingle();
    if (profileError) void reportSystemError("emails.bounce-alert.profile", profileError, { userId: row.user_id });
    const { data: owner } = await db.auth.admin.getUserById(row.user_id);
    const signInEmail = owner?.user?.email?.trim() || null;
    const ownerEmail = alertRecipient(profile?.alert_email, signInEmail);
    if (!ownerEmail) return;

    const link = send?.event_id ? `${appUrl}/events/${send.event_id}/share#sent` : `${appUrl}/`;
    const html = renderEmailShell({
      body: buildBounceAlertBody({ recipient: row.email, eventName, status, detail }),
      galleryUrl: link,
      fromName: "Pixeltrunk",
      buttonLabel: "Check the address",
    });

    const send1 = async (to: string) => {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: `Pixeltrunk <${process.env.RESEND_FROM_EMAIL || "gallery@resend.dev"}>`,
          to: [to],
          subject: `Didn't arrive: ${eventName ?? "your gallery"} to ${row.email}`,
          html,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Resend answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    };

    try {
      await send1(ownerEmail);
    } catch (err) {
      // A chosen alert address that Resend refuses (or that times out) must
      // not swallow the alert: report it, then try the sign-in email, the
      // address that always received these before migration 111. A timeout
      // that did deliver costs one duplicate alert, which beats none.
      if (!signInEmail || signInEmail === ownerEmail) throw err;
      void reportSystemError("emails.bounce-alert.chosen-address", err, { userId: row.user_id });
      await send1(signInEmail);
    }
  } catch (err) {
    void reportSystemError("emails.bounce-alert", err, { userId: row.user_id });
  }
}
