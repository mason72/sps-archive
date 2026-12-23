import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

/**
 * The proxy half of the membership gate (app-access.ts): a signed-in account
 * the invite flow made, that has not joined, reaches no app page and no
 * private API, lands on /signup/confirm from "/" as well, and can still reach
 * the pages and calls that let it finish.
 */

const h = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));

vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: h.user } }) } }),
}));

import { proxy } from "./proxy";

const GATED = { id: "u1", invited_at: "2026-11-29T00:00:00Z", app_metadata: {} };
const JOINED = { id: "u1", invited_at: "2026-11-29T00:00:00Z", app_metadata: { pt_joined: true } };
const LEGACY = { id: "u0", invited_at: null, app_metadata: {} };

const get = (path: string) =>
  proxy(new NextRequest(`https://app.pixeltrunk.com${path}`, { headers: { host: "app.pixeltrunk.com" } }));

describe("proxy membership gate", () => {
  beforeEach(() => {
    h.user = GATED;
  });

  it("refuses a gated session on a private API with 403", async () => {
    const res = await get("/api/events");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "signup_incomplete" });
  });

  it("sends a gated session's app pages, and the home page, to /signup/confirm", async () => {
    for (const path of ["/events/abc", "/"]) {
      const res = await get(path);
      expect(res.status).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname).toBe("/signup/confirm");
    }
  });

  it("lets a gated session reach the pages and call that finish joining", async () => {
    for (const path of ["/signup/confirm", "/api/auth/signup/complete"]) {
      const res = await get(path);
      expect(res.headers.get("location")).toBeNull();
      expect(res.status).toBe(200);
    }
  });

  it("does not touch a joined or older account", async () => {
    for (const u of [JOINED, LEGACY]) {
      h.user = u;
      const res = await get("/api/events");
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });
});

describe("proxy: picks links", () => {
  beforeEach(() => {
    h.user = null;
  });

  it("opens the shared page and its photos to anyone", async () => {
    for (const path of ["/picks/abc", "/picks/abc/photo/0123"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("keeps the owner's side behind sign-in", async () => {
    for (const path of ["/api/picks", "/api/picks/abc", "/api/search/warm", "/picksomething"]) {
      const res = await get(path);
      expect(res.status, path).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname, path).toBe("/login");
    }
  });
});
