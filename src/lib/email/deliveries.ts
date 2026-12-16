/**
 * Delivery status for gallery emails (migration 108, 2026-12-11).
 *
 * A gallery email goes out as one Resend email per recipient. Each carries the
 * tag `pt_delivery=<email_send_recipients.id>`, and the Resend webhook
 * (/api/webhooks/resend) moves that row's status forward. This file holds the
 * pure rules both routes and the history UI share. No Node imports: the
 * history UI bundles this file for the browser (the signature check lives in
 * resend-signature.ts, server only).
 */

export const DELIVERY_STATUSES = [
  "sending",
  "sent",
  "delayed",
  "delivered",
  "bounced",
  "complained",
  "suppressed",
  "failed",
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** The Resend tag name carrying our row id. Letters, digits, _ and - only. */
export const DELIVERY_TAG = "pt_delivery";

/**
 * Statuses only move FORWARD. Webhooks arrive out of order and are retried,
 * so a late "delivered" must never overwrite a "bounced", and a retried
 * "sent" must never undo a "delivered". The four end states share one rank:
 * whichever lands first stands (a complaint after a bounce is not a thing).
 * "complained" means it arrived and was marked as spam, so it ranks above
 * delivered rather than beside the failures in meaning, but it is still final.
 */
const RANK: Record<DeliveryStatus, number> = {
  sending: 0,
  sent: 1,
  delayed: 2,
  delivered: 3,
  bounced: 4,
  complained: 4,
  suppressed: 4,
  failed: 4,
};

/** The statuses that mean "this person did not get it", which alert the owner. */
export const UNDELIVERED: ReadonlySet<DeliveryStatus> = new Set(["bounced", "suppressed", "failed"]);

export function isDeliveryStatus(s: unknown): s is DeliveryStatus {
  return typeof s === "string" && (DELIVERY_STATUSES as readonly string[]).includes(s);
}

/** The status to write, or null when the incoming event must not change the row. */
export function nextStatus(current: DeliveryStatus, incoming: DeliveryStatus): DeliveryStatus | null {
  return RANK[incoming] > RANK[current] ? incoming : null;
}

/**
 * Resend webhook event type → our status. Opens, clicks and anything Resend
 * adds later return null and are acknowledged without a write.
 */
export function statusFromEventType(type: unknown): DeliveryStatus | null {
  switch (type) {
    case "email.sent":
      return "sent";
    case "email.delivery_delayed":
      return "delayed";
    case "email.delivered":
      return "delivered";
    case "email.bounced":
      return "bounced";
    case "email.complained":
      return "complained";
    case "email.suppressed":
      return "suppressed";
    case "email.failed":
      return "failed";
    default:
      return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Our row id from the event's tags, or null when the email is not one of ours.
 * The Resend account is shared with other TDP apps, so most events that reach
 * the webhook belong to someone else; the tag is how we tell. Resend has sent
 * tags both as an object ({name: value}) and as a list ([{name, value}]), so
 * both are read.
 */
export function deliveryIdFromTags(tags: unknown): string | null {
  let value: unknown = null;
  if (Array.isArray(tags)) {
    const hit = tags.find(
      (t) => t && typeof t === "object" && (t as { name?: unknown }).name === DELIVERY_TAG
    ) as { value?: unknown } | undefined;
    value = hit?.value;
  } else if (tags && typeof tags === "object") {
    value = (tags as Record<string, unknown>)[DELIVERY_TAG];
  }
  return typeof value === "string" && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/** Resend's own explanation of a bounce or failure, short enough to show. */
export function undeliveredDetail(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const d = data as {
    bounce?: { message?: unknown; subType?: unknown };
    failed?: { reason?: unknown };
    suppressed?: { message?: unknown; type?: unknown };
  };
  const raw =
    d.bounce?.message ?? d.failed?.reason ?? d.suppressed?.message ?? d.bounce?.subType ?? d.suppressed?.type;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.trim().slice(0, 300);
}

/** Plain-English label for the history UI. */
export function deliveryLabel(status: DeliveryStatus | "legacy"): string {
  switch (status) {
    case "legacy":
      return "Sent";
    case "sending":
      return "Sending";
    case "sent":
      return "Accepted";
    case "delayed":
      return "Delayed";
    case "delivered":
      return "Delivered";
    case "bounced":
      return "Bounced";
    case "complained":
      return "Marked as spam";
    case "suppressed":
      return "Blocked";
    case "failed":
      return "Failed";
  }
}

/**
 * The account's "alerts go to" address, as typed. Blank means "use my sign-in
 * email" (stored as null). The same shape the database constraint enforces
 * (migration 111), so the screen, the API and the column agree.
 */
export function normalizeAlertEmail(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false };
  const value = raw.trim();
  if (value === "") return { ok: true, value: null };
  // Stricter than the column's CHECK (which only needs x@y.z), never looser,
  // so anything this accepts the database accepts too: no empty domain
  // labels (a@..com) and none of the characters that end an address in a
  // header (<>(),;" and spaces).
  if (value.length > 254 || !/^[^\s@<>(),;"]+@[^\s@<>(),;".]+(\.[^\s@<>(),;".]+)+$/.test(value)) return { ok: false };
  return { ok: true, value };
}

/** Where a bounce alert goes: the account's alert address, else its sign-in email. */
export function alertRecipient(alertEmail: string | null | undefined, signInEmail: string | null | undefined): string | null {
  const chosen = normalizeAlertEmail(alertEmail ?? null);
  if (chosen.ok && chosen.value) return chosen.value;
  return signInEmail?.trim() || null;
}
