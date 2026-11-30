import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * A recovery link confirms the account it is for and sets a password, with
 * no invite-list check. So it must never go to an UNCONFIRMED account (an
 * invited signup that has not finished, possibly one whose invite was
 * revoked); finishing goes through /signup. Confirmed accounts are unchanged.
 */

const h = vi.hoisted(() => ({
  link: vi.fn(),
  fetch: vi.fn(async () => new Response("{}", { status: 200 })),
  invite: true,
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    auth: { admin: { generateLink: h.link } },
    from: () => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = () => q;
      q.maybeSingle = async () => ({ data: h.invite ? { email: "person@studio.test" } : null, error: null });
      return q;
    },
  }),
}));
vi.mock("@/lib/security/rate-limit", () => ({
  checkAuthRateLimit: vi.fn(async () => true),
  clientIp: () => "203.0.113.1",
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { POST } from "./route";

const req = () =>
  new NextRequest("https://app.pixeltrunk.com/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email: "person@studio.test" }),
  });

describe("POST /api/auth/forgot-password", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.pixeltrunk.com");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", h.fetch);
    h.fetch.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends nothing to an unconfirmed account, and says the same as always", async () => {
    h.link.mockResolvedValue({
      data: { properties: { hashed_token: "h" }, user: { id: "u", email_confirmed_at: null } },
      error: null,
    });
    const res = await POST(req());
    expect(await res.json()).toEqual({ success: true });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("still sends the reset link to a confirmed account", async () => {
    h.link.mockResolvedValue({
      data: { properties: { hashed_token: "h" }, user: { id: "u", email_confirmed_at: "2026-01-01T00:00:00Z" } },
      error: null,
    });
    await POST(req());
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/auth/forgot-password: accounts the invite flow made", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.pixeltrunk.com");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", h.fetch);
    h.fetch.mockClear();
    h.link.mockResolvedValue({
      data: {
        properties: { hashed_token: "h" },
        user: { id: "u", email: "person@studio.test", email_confirmed_at: "2026-11-29T00:00:00Z", invited_at: "2026-11-29T00:00:00Z" },
      },
      error: null,
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    h.invite = true;
  });

  it("sends nothing once the invite is withdrawn, even though the account is confirmed", async () => {
    h.invite = false;
    expect(await (await POST(req())).json()).toEqual({ success: true });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("still helps an invitee whose invite stands", async () => {
    await POST(req());
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
});
