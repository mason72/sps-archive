import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * A locked gallery's favorites sit behind its password like the rest of it.
 * The routes bound the share id to the slug but never asked for the password
 * cookie, so anyone who learned a share id could read, add and remove
 * favorites on a locked gallery (pilot sweep, 2026-11-29).
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
}));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => h.db!.client }));
vi.mock("@/lib/analytics/log", () => ({ logActivity: vi.fn() }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { GET, POST, DELETE } from "./route";
import { mintGalleryAuthToken } from "@/lib/gallery/password-cookie";

const IMG = "11111111-1111-4111-8111-111111111111";
const share = {
  id: "share-1",
  slug: "abc",
  is_active: true,
  allow_favorites: true,
  event_id: "ev-1",
  share_type: "full",
  image_ids: null,
  password_hash: "hash-v1",
};

function seed() {
  return fakeSupabase({
    shares: [{ ...share, events: { user_id: "owner" } }],
    images: [{ id: IMG, event_id: "ev-1", events: { user_id: "owner" } }],
    favorites: [{ share_id: "share-1", image_id: IMG, created_at: "2026-11-01T00:00:00Z" }],
    events: [{ id: "ev-1", user_id: "owner" }],
  });
}

const ctx = { params: Promise.resolve({ slug: "abc" }) };
function req(method: string, cookie?: string, body?: unknown, qs = "") {
  return new NextRequest(`https://app.pixeltrunk.com/api/gallery/abc/favorites${qs}`, {
    method,
    headers: cookie ? { cookie: `gallery_auth_abc=${cookie}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("guest favorites on a password-protected gallery", () => {
  beforeEach(() => {
    vi.stubEnv("GALLERY_SESSION_SECRET", "fav-test-secret");
    h.db = seed();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("refuses every verb without the password cookie, and changes nothing", async () => {
    expect((await GET(req("GET", undefined, undefined, "?shareId=share-1"), ctx)).status).toBe(401);
    expect((await POST(req("POST", undefined, { imageId: IMG, shareId: "share-1" }), ctx)).status).toBe(401);
    expect((await DELETE(req("DELETE", undefined, { imageId: IMG, shareId: "share-1" }), ctx)).status).toBe(401);
    expect(h.db!.tables.favorites).toHaveLength(1);
  });

  it("refuses the old cookie value (the bare share id)", async () => {
    expect((await DELETE(req("DELETE", "share-1", { imageId: IMG, shareId: "share-1" }), ctx)).status).toBe(401);
    expect(h.db!.tables.favorites).toHaveLength(1);
  });

  it("works for a guest who passed the password", async () => {
    const token = mintGalleryAuthToken(share)!;
    const res = await GET(req("GET", token, undefined, "?shareId=share-1"), ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).favorites).toEqual([{ imageId: IMG, createdAt: "2026-11-01T00:00:00Z" }]);
    expect((await DELETE(req("DELETE", token, { imageId: IMG, shareId: "share-1" }), ctx)).status).toBe(200);
    expect(h.db!.tables.favorites).toHaveLength(0);
  });
});
