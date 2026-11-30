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
