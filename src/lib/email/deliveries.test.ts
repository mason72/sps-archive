import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import {
  DELIVERY_TAG,
  alertRecipient,
  normalizeAlertEmail,
  deliveryIdFromTags,
  nextStatus,
  statusFromEventType,
  undeliveredDetail,
} from "./deliveries";
import { verifyResendSignature } from "./resend-signature";

const ROW = "0b6f6a3e-7d1c-4c3a-9a51-2f6b8f0d1e22";

describe("nextStatus", () => {
  it("moves forward", () => {
    expect(nextStatus("sending", "sent")).toBe("sent");
    expect(nextStatus("sent", "delivered")).toBe("delivered");
    expect(nextStatus("delayed", "bounced")).toBe("bounced");
    expect(nextStatus("delivered", "complained")).toBe("complained");
  });
  it("never moves back, so out-of-order and retried events are harmless", () => {
    expect(nextStatus("delivered", "sent")).toBeNull();
    expect(nextStatus("bounced", "delivered")).toBeNull();
    expect(nextStatus("delivered", "delayed")).toBeNull();
    expect(nextStatus("delivered", "delivered")).toBeNull();
  });
  it("keeps the first end state", () => {
    expect(nextStatus("bounced", "complained")).toBeNull();
    expect(nextStatus("suppressed", "failed")).toBeNull();
  });
});

describe("statusFromEventType", () => {
  it("maps delivery events and ignores the rest", () => {
    expect(statusFromEventType("email.bounced")).toBe("bounced");
    expect(statusFromEventType("email.delivered")).toBe("delivered");
    expect(statusFromEventType("email.opened")).toBeNull();
    expect(statusFromEventType("contact.created")).toBeNull();
    expect(statusFromEventType(undefined)).toBeNull();
  });
});

describe("deliveryIdFromTags", () => {
  it("reads the tag as an object or as a list", () => {
    expect(deliveryIdFromTags({ [DELIVERY_TAG]: ROW })).toBe(ROW);
    expect(deliveryIdFromTags([{ name: "x", value: "y" }, { name: DELIVERY_TAG, value: ROW }])).toBe(ROW);
  });
  it("returns null for other apps' emails and for junk", () => {
    expect(deliveryIdFromTags(undefined)).toBeNull();
    expect(deliveryIdFromTags({ category: "confirm_email" })).toBeNull();
    expect(deliveryIdFromTags({ [DELIVERY_TAG]: "not-a-uuid" })).toBeNull();
    expect(deliveryIdFromTags([{ name: DELIVERY_TAG }])).toBeNull();
  });
});

describe("undeliveredDetail", () => {
  it("prefers Resend's message", () => {
    expect(undeliveredDetail({ bounce: { message: "Mailbox does not exist", subType: "General" } })).toBe(
      "Mailbox does not exist"
    );
    expect(undeliveredDetail({ failed: { reason: "reached_daily_quota" } })).toBe("reached_daily_quota");
    expect(undeliveredDetail({})).toBeNull();
    expect(undeliveredDetail(null)).toBeNull();
  });
});

describe("verifyResendSignature", () => {
  // A real-shaped secret: whsec_ + base64 of 24 random-looking bytes.
  const keyBytes = Buffer.from("pixeltrunk-test-key-0123", "utf8");
  const secret = `whsec_${keyBytes.toString("base64")}`;
  const id = "msg_2abc";
  const nowMs = 1_765_400_000_000;
  const timestamp = String(Math.floor(nowMs / 1000));
  const body = JSON.stringify({ type: "email.bounced", data: { tags: { [DELIVERY_TAG]: ROW } } });
  // Computed independently of the function under test.
  const good = createHmac("sha256", keyBytes).update(`${id}.${timestamp}.${body}`).digest("base64");

  it("accepts a correct signature, including one among several", () => {
    expect(verifyResendSignature({ secret, id, timestamp, signature: `v1,${good}`, body, nowMs })).toBe(true);
    expect(
      verifyResendSignature({ secret, id, timestamp, signature: `v1,AAAA v1,${good}`, body, nowMs })
    ).toBe(true);
  });
  it("refuses a changed body, a wrong secret, a missing header, an old timestamp", () => {
    expect(verifyResendSignature({ secret, id, timestamp, signature: `v1,${good}`, body: body + " ", nowMs })).toBe(
      false
    );
    expect(
      verifyResendSignature({
        secret: `whsec_${Buffer.from("another-key-entirely-xx").toString("base64")}`,
        id,
        timestamp,
        signature: `v1,${good}`,
        body,
        nowMs,
      })
    ).toBe(false);
    expect(verifyResendSignature({ secret, id, timestamp, signature: null, body, nowMs })).toBe(false);
    expect(
      verifyResendSignature({ secret, id, timestamp, signature: `v1,${good}`, body, nowMs: nowMs + 10 * 60_000 })
    ).toBe(false);
    expect(verifyResendSignature({ secret, id, timestamp, signature: `v2,${good}`, body, nowMs })).toBe(false);
  });
});

describe("the account's alert address", () => {
  it("blank means 'use my sign-in email', stored as null", () => {
    expect(normalizeAlertEmail("")).toEqual({ ok: true, value: null });
    expect(normalizeAlertEmail("   ")).toEqual({ ok: true, value: null });
    expect(normalizeAlertEmail(null)).toEqual({ ok: true, value: null });
    expect(normalizeAlertEmail(undefined)).toEqual({ ok: true, value: null });
  });

  it("keeps a real address, trimmed, and refuses anything else", () => {
    expect(normalizeAlertEmail("  me@studio.com ")).toEqual({ ok: true, value: "me@studio.com" });
    for (const bad of [
      "me", "me@", "@studio.com", "me@studio", "me @studio.com", "a@b.c d", "a@..com", "a@studio.", "me@studio.com>",
      "Mason <me@studio.com>", "a,b@studio.com", 42, {},
    ]) {
      expect(normalizeAlertEmail(bad)).toEqual({ ok: false });
    }
    expect(normalizeAlertEmail(`${"a".repeat(250)}@b.co`)).toEqual({ ok: false });
  });

  it("the alert goes to the alert address when set, else the sign-in email", () => {
    expect(alertRecipient("me@studio.com", "info@studio.com")).toBe("me@studio.com");
    expect(alertRecipient(null, "info@studio.com")).toBe("info@studio.com");
    expect(alertRecipient("", "info@studio.com")).toBe("info@studio.com");
    // A malformed stored value can never send the alert nowhere.
    expect(alertRecipient("not an email", "info@studio.com")).toBe("info@studio.com");
    expect(alertRecipient(null, null)).toBeNull();
  });
});
