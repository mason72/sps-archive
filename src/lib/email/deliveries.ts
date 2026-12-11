import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Delivery status for gallery emails (migration 108, 2026-12-11).
 *
 * A gallery email goes out as one Resend email per recipient. Each carries the
 * tag `pt_delivery=<email_send_recipients.id>`, and the Resend webhook
 * (/api/webhooks/resend) moves that row's status forward. This file holds the
 * pure rules both routes and the history UI share.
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

/** How long a signed webhook stays acceptable, either side of now (replay guard). */
const SIGNATURE_TOLERANCE_S = 5 * 60;

/**
 * Verify a Resend webhook. Resend signs with Svix: HMAC-SHA256 over
 * `${svix-id}.${svix-timestamp}.${raw body}`, keyed with the base64 part of
 * the `whsec_` secret; the header lists one or more `v1,<base64>` signatures
 * separated by spaces (several during a secret rotation). Hand-written rather
 * than a dependency: it is twenty lines, and the tests below pin it against a
 * signature computed independently.
 */
export function verifyResendSignature(input: {
  secret: string;
  id: string | null;
  timestamp: string | null;
  signature: string | null;
  body: string;
  nowMs?: number;
}): boolean {
  const { secret, id, timestamp, signature, body } = input;
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) return false;
  const now = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(now - ts) > SIGNATURE_TOLERANCE_S) return false;

  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();

  for (const part of signature.split(" ")) {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) continue;
    const given = Buffer.from(sig, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return true;
  }
  return false;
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
