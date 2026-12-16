import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { createHmac } from "node:crypto";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * The Resend webhook moves a gallery email's per-recipient status forward and
 * alerts the owner once when it did not arrive. The Resend account is shared
 * with other apps, so anything without our tag or a known id is ignored.
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    ...(h.db!.client as object),
    auth: { admin: { getUserById: async () => ({ data: { user: { email: "owner@studio.test" } } }) } },
  }),
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { POST } from "./route";

const KEY = Buffer.from("resend-webhook-test-key!");
const SECRET = `whsec_${KEY.toString("base64")}`;
const ROW = "0b6f6a3e-7d1c-4c3a-9a51-2f6b8f0d1e22";
const SEND = "5d1a4a2e-1111-4c3a-9a51-2f6b8f0d1e22";

function signed(event: unknown, secret = KEY) {
  const body = JSON.stringify(event);
  const id = "msg_test";
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", secret).update(`${id}.${ts}.${body}`).digest("base64");
  return new NextRequest("https://app.pixeltrunk.com/api/webhooks/resend", {
    method: "POST",
    body,
    headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
  });
}

const ev = (type: string, data: Record<string, unknown> = {}) => ({
  type,
  created_at: "2026-12-11T19:00:00.000Z",
  data: { email_id: "re_1", tags: { pt_delivery: ROW }, ...data },
});

describe("POST /api/webhooks/resend", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    h.db = fakeSupabase({
      email_send_recipients: [
        { id: ROW, send_id: SEND, user_id: "me", email: "client@x.test", status: "sent", resend_id: null, alerted_at: null },
      ],
      email_sends: [{ id: SEND, user_id: "me", event_id: "ev-1", subject: "Your photos" }],
      events: [{ id: "ev-1", user_id: "me", name: "WebexOne" }],
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const row = () => h.db!.tables.email_send_recipients[0];

  it("is closed until the secret is set, and refuses a bad signature", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", "");
    expect((await POST(signed(ev("email.delivered")))).status).toBe(503);
    vi.stubEnv("RESEND_WEBHOOK_SECRET", SECRET);
    expect((await POST(signed(ev("email.delivered"), Buffer.from("some-other-key-entirely")))).status).toBe(401);
    expect(row().status).toBe("sent");
  });

  it("records delivery and the Resend id", async () => {
    const res = await POST(signed(ev("email.delivered")));
    expect(res.status).toBe(200);
    expect(row()).toMatchObject({ status: "delivered", resend_id: "re_1", status_at: "2026-12-11T19:00:00.000Z" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores another app's email: no tag, unknown id", async () => {
    const res = await POST(signed(ev("email.bounced", { tags: { category: "invoice" }, email_id: "re_other" })));
    expect(res.status).toBe(200);
    expect(row().status).toBe("sent");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finds an untagged event by the stored Resend id", async () => {
    row().resend_id = "re_1";
    await POST(signed(ev("email.delivered", { tags: undefined })));
    expect(row().status).toBe("delivered");
  });

  it("a bounce stores the reason and alerts the owner exactly once", async () => {
    const bounce = ev("email.bounced", { bounce: { message: "Mailbox does not exist", type: "Permanent" } });
    expect((await POST(signed(bounce))).status).toBe(200);
    expect(row()).toMatchObject({ status: "bounced", detail: "Mailbox does not exist" });
    expect(row().alerted_at).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const alert = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(alert.to).toEqual(["owner@studio.test"]);
    expect(alert.subject).toBe("Didn't arrive: WebexOne to client@x.test");
    expect(alert.html).toContain("https://app.pixeltrunk.com/events/ev-1/share#sent");

    // Resend retries the same event: no second write, no second alert.
    await POST(signed(bounce));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends the alert to the account's chosen alert address when it has one", async () => {
    h.db!.tables.user_profiles = [
      { user_id: "someone-else", alert_email: "wrong@studio.test" },
      { user_id: "me", alert_email: "mason@studio.test" },
    ];
    await POST(signed(ev("email.bounced", { bounce: { message: "No such user" } })));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).to).toEqual(["mason@studio.test"]);
  });

  it("falls back to the sign-in email when Resend refuses the chosen address", async () => {
    h.db!.tables.user_profiles = [{ user_id: "me", alert_email: "mason@typo.test" }];
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response('{"message":"invalid to"}', { status: 422 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await POST(signed(ev("email.bounced", { bounce: { message: "No such user" } })));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).to).toEqual(["mason@typo.test"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).to).toEqual(["owner@studio.test"]);
  });

  it("does not retry the same address when the sign-in email itself is refused", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    await POST(signed(ev("email.bounced", { bounce: { message: "No such user" } })));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(row().alerted_at).toBeTruthy();
  });

  it("a late 'delivered' never overwrites a bounce", async () => {
    row().status = "bounced";
    await POST(signed(ev("email.delivered")));
    expect(row().status).toBe("bounced");
  });

  it("settles a send a timeout left 'sending', and only that", async () => {
    h.db!.tables.email_sends[0].status = "sending";
    await POST(signed(ev("email.sent")));
    expect(h.db!.tables.email_sends[0].status).toBe("sent");
    h.db!.tables.email_sends[0].status = "failed";
    row().status = "sent";
    await POST(signed(ev("email.delivered")));
    expect(h.db!.tables.email_sends[0].status).toBe("failed");
  });

  it("ignores opens and clicks", async () => {
    await POST(signed(ev("email.opened")));
    expect(row().status).toBe("sent");
  });
});
