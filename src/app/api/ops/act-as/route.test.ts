import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * Every act-as start and stop leaves a row in act_as_audit, and a start that
 * cannot be recorded does not happen. Before migration 104 there was no
 * trail at all, so these fail against the old route.
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
  admin: { id: "admin-1", email: "mason@studio.test" } as { id: string; email: string } | null,
}));

vi.mock("@/lib/auth/admin", () => ({
  requireAdmin: async () =>
    h.admin
      ? {
          user: h.admin,
          supabase: {
            ...(h.db!.client as object),
            auth: {
              admin: {
                getUserById: async (id: string) =>
                  id === "team-1"
                    ? { data: { user: { id: "team-1", email: "info@studio.test" } }, error: null }
                    : { data: { user: null }, error: { message: "nope" } },
              },
            },
          },
        }
      : null,
}));
vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () => ({
    realUser: h.admin,
    user: h.admin,
    supabase: h.db!.client,
    error: null,
    actingAs: false,
  }),
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { POST, DELETE } from "./route";
import { encodeActAs } from "@/lib/auth/impersonation";

function req(method: string, body?: unknown, cookie?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-forwarded-for": "198.51.100.4, 10.0.0.1",
    "user-agent": "TestBrowser/1.0",
  };
  if (cookie) headers.cookie = `pt-act-as=${cookie}`;
  return new NextRequest("https://app.pixeltrunk.com/api/ops/act-as", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("/api/ops/act-as audit trail", () => {
  beforeEach(() => {
    vi.stubEnv("GALLERY_SESSION_SECRET", "act-as-test-secret");
    h.db = fakeSupabase({ act_as_audit: [] });
    h.admin = { id: "admin-1", email: "mason@studio.test" };
  });
  afterEach(() => vi.unstubAllEnvs());

  it("records who started acting as whom, from where, before setting the cookie", async () => {
    const res = await POST(req("POST", { userId: "team-1" }));
    expect(res.status).toBe(200);
    expect(res.cookies.get("pt-act-as")?.value).toBeTruthy();
    expect(h.db!.tables.act_as_audit).toEqual([
      expect.objectContaining({
        action: "start",
        admin_user_id: "admin-1",
        admin_email: "mason@studio.test",
        target_user_id: "team-1",
        target_email: "info@studio.test",
        ip: "198.51.100.4",
        user_agent: "TestBrowser/1.0",
      }),
    ]);
  });

  it("refuses the switch when the trail cannot be written", async () => {
    h.db = fakeSupabase({ act_as_audit: [] }, { errors: { "act_as_audit:insert": { message: "down" } } });
    const res = await POST(req("POST", { userId: "team-1" }));
    expect(res.status).toBe(503);
    expect(res.cookies.get("pt-act-as")).toBeUndefined();
  });

  it("a non-admin gets 404 and leaves no row", async () => {
    h.admin = null;
    const res = await POST(req("POST", { userId: "team-1" }));
    expect(res.status).toBe(404);
    expect(h.db!.tables.act_as_audit).toEqual([]);
  });

  it("records the end when the admin switches back, and clears the cookie", async () => {
    const cookie = encodeActAs("team-1", "info@studio.test")!;
    const res = await DELETE(req("DELETE", undefined, cookie));
    expect(res.status).toBe(200);
    expect(res.cookies.get("pt-act-as")?.value).toBe("");
    expect(h.db!.tables.act_as_audit).toEqual([
      expect.objectContaining({ action: "end", end_reason: "stopped", target_user_id: "team-1", admin_user_id: "admin-1" }),
    ]);
  });

  it("clears the cookie even when the end cannot be recorded", async () => {
    h.db = fakeSupabase({ act_as_audit: [] }, { errors: { "act_as_audit:insert": { message: "down" } } });
    const cookie = encodeActAs("team-1", "info@studio.test")!;
    const res = await DELETE(req("DELETE", undefined, cookie));
    expect(res.status).toBe(200);
    expect(res.cookies.get("pt-act-as")?.value).toBe("");
  });

  it("a forged cookie records nothing", async () => {
    const res = await DELETE(req("DELETE", undefined, "dGVhbS0xOnggQHk.deadbeef"));
    expect(res.status).toBe(200);
    expect(h.db!.tables.act_as_audit).toEqual([]);
  });

  it("a failed start over an active act-as also clears that cookie (its end is on record)", async () => {
    let inserts = 0;
    h.db = fakeSupabase({ act_as_audit: [] });
    const realFrom = (h.db.client as unknown as { from: (t: string) => Record<string, unknown> }).from;
    (h.db.client as unknown as { from: (t: string) => unknown }).from = (t: string) => {
      const q = realFrom(t);
      const insert = q.insert as (p: unknown) => unknown;
      q.insert = (p: unknown) => {
        inserts++;
        if (inserts === 2) return { then: (r: (v: unknown) => unknown) => Promise.resolve({ error: { message: "down" } }).then(r) };
        return insert(p);
      };
      return q;
    };
    const cookie = encodeActAs("other-9", "other@studio.test")!;
    const res = await POST(req("POST", { userId: "team-1" }, cookie));
    expect(res.status).toBe(503);
    expect(res.cookies.get("pt-act-as")?.value).toBe("");
  });

  it("re-starting the same account still closes the earlier session", async () => {
    const cookie = encodeActAs("team-1", "info@studio.test")!;
    await POST(req("POST", { userId: "team-1" }, cookie));
    expect(h.db!.tables.act_as_audit.map((r) => r.action)).toEqual(["end", "start"]);
  });

  it("starting over an active act-as ends the old one first", async () => {
    const cookie = encodeActAs("other-9", "other@studio.test")!;
    await POST(req("POST", { userId: "team-1" }, cookie));
    expect(h.db!.tables.act_as_audit.map((r) => [r.action, r.target_user_id, r.end_reason ?? null])).toEqual([
      ["end", "other-9", "replaced"],
      ["start", "team-1", null],
    ]);
  });
});
