import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * Invited signup must prove the email before it grants anything. The old
 * route created the account CONFIRMED with the password typed on the form,
 * so whoever typed an invited address first owned it (pilot audit,
 * 2026-11-14). These tests fail against that code: it called
 * `admin.createUser({ email_confirm: true, password })`.
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
  admin: {
    createUser: vi.fn(),
    generateLink: vi.fn(),
    deleteUser: vi.fn(async () => ({ error: null })),
    listUsers: vi.fn(async () => ({ data: { users: h.users, nextPage: null }, error: null })),
  },
  sent: [] as { to: string; url: string }[],
  users: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({ ...(h.db!.client as object), auth: { admin: h.admin } }),
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/security/rate-limit", () => ({
  checkAuthRateLimit: vi.fn(async () => true),
  clientIp: () => "203.0.113.9",
}));
vi.mock("@/lib/emails/confirm-signup", () => ({
  sendSignupConfirmEmail: vi.fn(async (to: string, url: string) => {
    h.sent.push({ to, url });
    return true;
  }),
}));

import { POST } from "./route";

function req(body: unknown, origin = "https://evil.example") {
  return new NextRequest("https://app.pixeltrunk.com/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });
}

describe("POST /api/auth/signup: proof of email before access", () => {
  beforeEach(() => {
    h.db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: null }] });
    h.admin.createUser.mockReset();
    h.admin.generateLink.mockReset();
    h.admin.generateLink.mockResolvedValue({
      data: { properties: { hashed_token: "hash-abc" }, user: { id: "u-new", email_confirmed_at: null } },
      error: null,
    });
    h.sent = [];
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.pixeltrunk.com");
    vi.stubEnv("RESEND_API_KEY", "re_test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("never creates a confirmed account, and never sets the typed password", async () => {
    const res = await POST(req({ email: "Invitee@Studio.test", password: "attacker-chosen", fullName: "X" }));
    expect(res.status).toBe(200);
    expect(h.admin.createUser).not.toHaveBeenCalled();
    expect(h.admin.generateLink).toHaveBeenCalledTimes(1);
    const arg = h.admin.generateLink.mock.calls[0][0];
    expect(arg).toMatchObject({ type: "invite", email: "invitee@studio.test" });
    expect(JSON.stringify(arg)).not.toContain("attacker-chosen");
    expect(JSON.stringify(arg)).not.toContain("email_confirm");
  });

  it("sends the one-time link to the invited address only, on the production host", async () => {
    await POST(req({ email: "invitee@studio.test" }));
    expect(h.sent).toEqual([
      {
        to: "invitee@studio.test",
        url: "https://app.pixeltrunk.com/signup/confirm?token_hash=hash-abc&type=invite",
      },
    ]);
  });

  it("answers the caller with no user and no session", async () => {
    const res = await POST(req({ email: "invitee@studio.test" }));
    expect(await res.json()).toEqual({ ok: true });
  });

  it("refuses an address that is not on the invite list, and sends nothing", async () => {
    const res = await POST(req({ email: "stranger@else.test" }));
    expect(res.status).toBe(403);
    expect(h.admin.generateLink).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });

  it("says 'already exists' for a confirmed account", async () => {
    h.admin.generateLink.mockResolvedValue({
      data: { properties: null, user: null },
      error: { message: "A user with this email address has already been registered", status: 422 },
    });
    const res = await POST(req({ email: "invitee@studio.test" }));
    expect(res.status).toBe(409);
    expect(h.sent).toEqual([]);
  });

  it("refuses to build a link without the production app URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    const res = await POST(req({ email: "invitee@studio.test" }));
    expect(res.status).toBe(500);
    expect(h.admin.generateLink).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/signup: rate limit per address, whatever the IP", () => {
  beforeEach(() => {
    h.db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: null }] });
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.pixeltrunk.com");
    vi.stubEnv("RESEND_API_KEY", "re_test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("checks the address on its own as well as with the IP", async () => {
    const { checkAuthRateLimit } = await import("@/lib/security/rate-limit");
    const mock = vi.mocked(checkAuthRateLimit);
    mock.mockClear();
    mock.mockImplementation(async (_s, _scope, _k, ip) => ip !== "any-ip");
    const res = await POST(req({ email: "invitee@studio.test" }));
    expect(res.status).toBe(429);
    mock.mockImplementation(async () => true);
  });

  it("refuses outside development when mail is not configured (the link would only reach a log)", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const res = await POST(req({ email: "invitee@studio.test" }));
    expect(res.status).toBe(500);
  });
});

describe("POST /api/auth/signup: an address that already has an account", () => {
  const registered = {
    data: { properties: null, user: null },
    error: { message: "A user with this email address has already been registered", status: 422 },
  };
  beforeEach(() => {
    h.db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: null }] });
    h.sent = [];
    h.users = [];
    h.admin.generateLink.mockReset();
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.pixeltrunk.com");
    vi.stubEnv("RESEND_API_KEY", "re_test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sends a sign-in link to finish a signup that opened its link but never joined", async () => {
    h.users = [{ id: "u1", email: "invitee@studio.test", invited_at: "2026-11-29T00:00:00Z", app_metadata: {} }];
    h.admin.generateLink
      .mockResolvedValueOnce(registered)
      .mockResolvedValueOnce({ data: { properties: { hashed_token: "hash-m" }, user: { id: "u1" } }, error: null });
    const res = await POST(req({ email: "invitee@studio.test" }));
    expect(res.status).toBe(200);
    expect(h.admin.generateLink.mock.calls[1][0]).toMatchObject({ type: "magiclink", email: "invitee@studio.test" });
    expect(h.sent[0].url).toBe("https://app.pixeltrunk.com/signup/confirm?token_hash=hash-m&type=magiclink");
  });

  it("re-sends a sign-in link when the join was stamped but the grant failed", async () => {
    h.db = fakeSupabase({ allowed_signups: [{ email: "invitee@studio.test", joined_at: "2026-11-29T01:00:00Z" }] });
    h.users = [{ id: "u1", email: "invitee@studio.test", invited_at: "2026-11-29T00:00:00Z", app_metadata: {} }];
    h.admin.generateLink
      .mockResolvedValueOnce(registered)
      .mockResolvedValueOnce({ data: { properties: { hashed_token: "hash-m2" }, user: { id: "u1" } }, error: null });
    expect((await POST(req({ email: "invitee@studio.test" }))).status).toBe(200);
  });

  it("says 'sign in' for an older account, and for one that already joined", async () => {
    h.users = [{ id: "u0", email: "invitee@studio.test", invited_at: null, app_metadata: {} }];
    h.admin.generateLink.mockResolvedValue(registered);
    expect((await POST(req({ email: "invitee@studio.test" }))).status).toBe(409);
    h.users = [{ id: "u1", email: "invitee@studio.test", invited_at: "2026-11-29T00:00:00Z", app_metadata: { pt_joined: true } }];
    expect((await POST(req({ email: "invitee@studio.test" }))).status).toBe(409);
    expect(h.sent).toEqual([]);
  });
});
