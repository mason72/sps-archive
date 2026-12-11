import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * The send record stores `template_id`, and the route used to write whatever
 * id the body named, another account's included (pilot LOW, 2026-11-29). A
 * foreign or malformed template id is now refused before anything is sent.
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
}));

vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () => ({ user: { id: "me", email: "me@studio.test" }, supabase: h.db!.client, error: null }),
}));
vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn(async () => {}) }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/cover/resolve-share-cover", () => ({ resolveShareCoverUrl: vi.fn(async () => null) }));
vi.mock("@/lib/cover/pool", () => ({ waitForCoverRaster: vi.fn(async () => "fresh") }));

import { POST } from "./route";

const MY_TEMPLATE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const THEIR_TEMPLATE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const req = (body: Record<string, unknown>) =>
  new NextRequest("https://app.pixeltrunk.com/api/emails/send", {
    method: "POST",
    body: JSON.stringify({ recipients: ["client@x.test"], subject: "Your photos", bodyHtml: "<p>Hi</p>", ...body }),
  });

describe("POST /api/emails/send: templateId ownership", () => {
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "");
    h.db = fakeSupabase({
      email_sends: [],
      user_profiles: [{ user_id: "me", display_name: "Me", business_name: null }],
      email_templates: [
        { id: MY_TEMPLATE, user_id: "me" },
        { id: THEIR_TEMPLATE, user_id: "them" },
      ],
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("stores the caller's own template id", async () => {
    const res = await POST(req({ templateId: MY_TEMPLATE }));
    expect(res.status).toBe(200);
    expect(h.db!.tables.email_sends).toHaveLength(1);
    expect(h.db!.tables.email_sends[0].template_id).toBe(MY_TEMPLATE);
  });

  it("refuses another account's template id and records nothing", async () => {
    const res = await POST(req({ templateId: THEIR_TEMPLATE }));
    expect(res.status).toBe(404);
    expect(h.db!.tables.email_sends).toHaveLength(0);
  });

  it("refuses a malformed template id", async () => {
    const res = await POST(req({ templateId: "not-a-uuid" }));
    expect(res.status).toBe(404);
    expect(h.db!.tables.email_sends).toHaveLength(0);
  });

  it("no template id is still fine", async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(200);
    expect(h.db!.tables.email_sends[0].template_id).toBeNull();
  });
});

/**
 * One email per recipient (2026-12-11, migration 108): each recipient gets a
 * delivery row BEFORE the send, Resend's batch call carries one email per row
 * tagged with that row's id, and the rows record Resend's answer.
 */
describe("POST /api/emails/send: per-recipient delivery", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    h.db = fakeSupabase({
      email_sends: [],
      email_send_recipients: [],
      user_profiles: [{ user_id: "me", display_name: "Me", business_name: null }],
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const sendTo = (recipients: string[]) => POST(req({ recipients }));

  it("sends one tagged email per recipient, dedupes, and copies the owner once, untagged", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: "re_1" }, { id: "re_2" }, { id: "re_owner" }] }), { status: 200 })
    );
    const res = await sendTo(["a@x.test", "b@x.test", "A@x.test "]);
    expect(res.status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails/batch");
    const batch = JSON.parse(init.body as string) as { to: string[]; bcc?: string[]; tags: { name: string; value: string }[] }[];
    // The owner's copy is its own email, last, with no tag: their bounce can
    // never be reported as a client's.
    expect(batch.map((e) => e.to)).toEqual([["a@x.test"], ["b@x.test"], ["me@studio.test"]]);
    expect(batch.every((e) => e.bcc === undefined)).toBe(true);
    expect(batch[2].tags).toBeUndefined();
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toMatch(/^gallery-send-/);

    const rows = h.db!.tables.email_send_recipients;
    expect(rows).toHaveLength(2);
    // Each client email's tag is its own row's id.
    expect(batch.slice(0, 2).map((e) => e.tags[0])).toEqual(rows.map((r) => ({ name: "pt_delivery", value: r.id })));
    expect(rows.map((r) => [r.status, r.resend_id])).toEqual([
      ["sent", "re_1"],
      ["sent", "re_2"],
    ]);
    expect(h.db!.tables.email_sends[0].status).toBe("sent");
  });

  it("does not undo a status the webhook already moved", async () => {
    fetchMock.mockImplementation(async () => {
      // The delivered event lands before Resend's answer is processed.
      h.db!.tables.email_send_recipients[0].status = "delivered";
      return new Response(JSON.stringify({ data: [{ id: "re_1" }] }), { status: 200 });
    });
    await sendTo(["a@x.test"]);
    expect(h.db!.tables.email_send_recipients[0]).toMatchObject({ status: "delivered", resend_id: "re_1" });
  });

  it("marks every recipient failed when Resend refuses the batch", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ message: "Invalid `to` field" }), { status: 422 }));
    const res = await sendTo(["a@x.test", "b@x.test"]);
    expect(res.status).toBe(200);
    expect(h.db!.tables.email_send_recipients.map((r) => [r.status, r.detail])).toEqual([
      ["failed", "Invalid `to` field"],
      ["failed", "Invalid `to` field"],
    ]);
    expect(h.db!.tables.email_sends[0].status).toBe("failed");
  });

  it("says 'unknown', not 'failed', when the call times out (a resend would duplicate)", async () => {
    fetchMock.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    const res = await sendTo(["a@x.test"]);
    expect((await res.json()).send.status).toBe("unknown");
    expect(h.db!.tables.email_send_recipients[0].status).toBe("sending");
    expect(h.db!.tables.email_sends[0].status).toBe("sending");
  });

  it("refuses an all-blank recipient list before anything is recorded", async () => {
    const res = await sendTo(["  ", ""]);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.db!.tables.email_sends).toHaveLength(0);
  });

  it("sends nothing when the delivery rows cannot be written", async () => {
    h.db = fakeSupabase(
      { email_sends: [], user_profiles: [{ user_id: "me", display_name: "Me", business_name: null }] },
      { errors: { "email_send_recipients:insert": { message: "boom" } } }
    );
    const res = await sendTo(["a@x.test"]);
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.db!.tables.email_sends[0].status).toBe("failed");
  });
});
