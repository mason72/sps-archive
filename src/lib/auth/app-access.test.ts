import { describe, it, expect, vi } from "vitest";
import { hasAppAccess } from "./app-access";

/**
 * The membership gate. An account the invited-signup flow made (`invited_at`)
 * has no access until /complete grants `pt_joined`; that is what keeps a
 * revoked invite revoked even though opening the link confirms the account.
 * Older accounts (no `invited_at`) are never gated.
 */

const h = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));

vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
  createServiceClient: () => ({}),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

describe("hasAppAccess", () => {
  it("lets an older account in, and nobody without a session", () => {
    expect(hasAppAccess({ invited_at: null, app_metadata: {} })).toBe(true);
    expect(hasAppAccess(null)).toBe(false);
  });

  it("keeps an invite-made account out until it has joined", () => {
    expect(hasAppAccess({ invited_at: "2026-11-29T00:00:00Z", app_metadata: {} })).toBe(false);
    expect(hasAppAccess({ invited_at: "2026-11-29T00:00:00Z", app_metadata: { pt_joined: "true" } })).toBe(false);
    expect(hasAppAccess({ invited_at: "2026-11-29T00:00:00Z", app_metadata: { pt_joined: true } })).toBe(true);
  });
});

describe("getAuthUser applies the gate to every API route", () => {
  it("refuses a signed-in, confirmed, invite-made account that has not joined", async () => {
    const { getAuthUser } = await import("./helpers");
    h.user = { id: "u1", email: "x@studio.test", email_confirmed_at: "2026-11-29T00:00:00Z", invited_at: "2026-11-29T00:00:00Z", app_metadata: {} };
    const r = await getAuthUser();
    expect(r.user).toBeNull();
    expect(r.realUser).toBeNull();
    expect(r.error?.status).toBe(403);
  });

  it("serves the same account once joined", async () => {
    const { getAuthUser } = await import("./helpers");
    h.user = { id: "u1", invited_at: "2026-11-29T00:00:00Z", app_metadata: { pt_joined: true } };
    const r = await getAuthUser();
    expect(r.error).toBeNull();
    expect(r.user?.id).toBe("u1");
  });
});
