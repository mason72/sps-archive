import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * Revoking an unused invite deletes its row and nothing else: an invite-made
 * account has no access without a standing invite (app-access.ts), so there
 * is no account to chase. A row joined while the revoke ran is reported as
 * joined, not as "revoked".
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
}));

vi.mock("@/lib/auth/admin", () => ({
  requireAdmin: async () => ({ user: { id: "admin-1" }, supabase: h.db!.client }),
}));
vi.mock("@/lib/emails/invite", () => ({ sendInviteEmail: vi.fn(async () => true) }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { DELETE } from "./route";

const del = (email: string) =>
  DELETE(new NextRequest("https://app.pixeltrunk.com/api/ops/invites", { method: "DELETE", body: JSON.stringify({ email }) }));

describe("DELETE /api/ops/invites", () => {
  beforeEach(() => {
    h.db = fakeSupabase({
      allowed_signups: [
        { email: "invitee@studio.test", joined_at: null },
        { email: "joined@studio.test", joined_at: "2026-11-01T00:00:00Z" },
      ],
    });
  });

  it("removes an unused invite", async () => {
    const res = await del("Invitee@studio.test");
    expect(res.status).toBe(200);
    expect(h.db!.tables.allowed_signups.map((r) => r.email)).toEqual(["joined@studio.test"]);
  });

  it("says 409 for a joined invite and keeps it", async () => {
    const res = await del("joined@studio.test");
    expect(res.status).toBe(409);
    expect(h.db!.tables.allowed_signups).toHaveLength(2);
  });

  it("says 404 when there is no invite", async () => {
    expect((await del("nobody@studio.test")).status).toBe(404);
  });
});
