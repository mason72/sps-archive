import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * /complete is the ONLY place an invite-made account gains access: it needs a
 * confirmed session and a standing invite, stamps the join, then sets the
 * `pt_joined` claim the gate reads (app-access.ts). It never deletes.
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
  user: null as Record<string, unknown> | null,
  updates: [] as { id: string; attrs: Record<string, unknown> }[],
  updateError: null as { message: string } | null,
  deleteUser: vi.fn(async () => ({ error: null })),
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    ...(h.db!.client as object),
    auth: {
      admin: {
        deleteUser: h.deleteUser,
        updateUserById: async (id: string, attrs: Record<string, unknown>) => {
          h.updates.push({ id, attrs });
          return { data: null, error: h.updateError };
        },
      },
    },
  }),
  createServerSupabaseClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { POST } from "./route";

describe("POST /api/auth/signup/complete", () => {
  beforeEach(() => {
    h.db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: null }] });
    h.user = {
      id: "u1",
      email: "Invitee@studio.test",
      email_confirmed_at: "2026-11-29T00:00:00Z",
      invited_at: "2026-11-29T00:00:00Z",
      app_metadata: { provider: "email" },
      user_metadata: {},
    };
    h.updates = [];
    h.updateError = null;
    h.deleteUser.mockClear();
  });

  it("refuses an anonymous caller", async () => {
    h.user = null;
    expect((await POST()).status).toBe(401);
  });

  it("refuses a session whose email was never confirmed, and grants nothing", async () => {
    h.user = { ...h.user!, email_confirmed_at: null };
    expect((await POST()).status).toBe(403);
    expect(h.db!.tables.allowed_signups[0].joined_at).toBeNull();
    expect(h.updates).toEqual([]);
  });

  it("refuses a withdrawn invite, grants nothing, deletes nothing", async () => {
    h.db = fakeSupabase({ allowed_signups: [] });
    expect((await POST()).status).toBe(403);
    expect(h.updates).toEqual([]);
    expect(h.deleteUser).not.toHaveBeenCalled();
  });

  it("stamps the join, THEN grants the claim, keeping the rest of app_metadata", async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    expect(h.db!.tables.allowed_signups[0].joined_at).toEqual(expect.any(String));
    const stamp = h.db!.calls.find((c) => c.table === "allowed_signups" && c.op === "update")!;
    expect(stamp.filters).toContainEqual({ fn: "is", args: ["joined_at", null] });
    expect(h.updates).toEqual([{ id: "u1", attrs: { app_metadata: { provider: "email", pt_joined: true } } }]);
  });

  it("a failed grant answers 500 and a second call grants it (idempotent)", async () => {
    h.updateError = { message: "auth down" };
    expect((await POST()).status).toBe(500);
    h.updateError = null;
    const again = await POST();
    expect(await again.json()).toMatchObject({ ok: true, alreadyJoined: true });
    expect(h.updates.at(-1)!.attrs).toEqual({ app_metadata: { provider: "email", pt_joined: true } });
  });

  it("does not re-grant an account that already has the claim", async () => {
    h.db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: "2026-11-29T01:00:00Z" }] });
    h.user = { ...h.user!, app_metadata: { pt_joined: true } };
    expect(await (await POST()).json()).toMatchObject({ ok: true, alreadyJoined: true });
    expect(h.updates).toEqual([]);
  });
});

describe("POST /api/auth/signup/complete: the zero-row stamp", () => {
  const confirmed = {
    id: "u1",
    email: "invitee@studio.test",
    email_confirmed_at: "2026-11-29T00:00:00Z",
    invited_at: "2026-11-29T00:00:00Z",
    app_metadata: {},
    user_metadata: {},
  };
  beforeEach(() => {
    h.user = { ...confirmed };
    h.updates = [];
    h.updateError = null;
  });

  function racing(after: "revoked" | "joined") {
    // The first read sees an unjoined invite; by the conditional update the
    // row has gone (a revoke) or been stamped by another tab.
    const db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: null }] });
    const realFrom = (db.client as unknown as { from: (t: string) => Record<string, unknown> }).from;
    (db.client as unknown as { from: (t: string) => unknown }).from = (t: string) => {
      const q = realFrom(t);
      const update = q.update as (p: unknown) => unknown;
      q.update = (p: unknown) => {
        if (after === "revoked") db.tables.allowed_signups.length = 0;
        else db.tables.allowed_signups[0].joined_at = "2026-11-29T02:00:00Z";
        return update(p);
      };
      return q;
    };
    return db;
  }

  it("a revoke that lands mid-call grants nothing (403)", async () => {
    h.db = racing("revoked");
    expect((await POST()).status).toBe(403);
    expect(h.updates).toEqual([]);
  });

  it("another tab stamping first still grants this session the claim", async () => {
    h.db = racing("joined");
    expect(await (await POST()).json()).toMatchObject({ ok: true, alreadyJoined: true });
    expect(h.updates).toHaveLength(1);
  });

  it("a failed stamp grants nothing", async () => {
    h.db = fakeSupabase(
      { allowed_signups: [{ email: "invitee@studio.test", joined_at: null }] },
      { errors: { "allowed_signups:update": { message: "down" } } }
    );
    expect((await POST()).status).toBe(500);
    expect(h.updates).toEqual([]);
  });
});
