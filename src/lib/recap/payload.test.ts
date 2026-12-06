import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * The recap page is gated by the gallery's own password cookie. It used to
 * accept the bare share id as that cookie (2026-11-29 fix, password-cookie.ts).
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
}));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => h.db!.client }));
vi.mock("@/lib/r2/client", () => ({
  getPresignedDownloadUrl: vi.fn(async () => "https://r2.test/x"),
  getThumbnailKey: (k: string) => k,
}));
vi.mock("@/lib/cover/pool", () => ({ fetchMosaicPool: vi.fn(async () => []), poolLeads: () => [] }));
vi.mock("./photo-count", () => ({
  countDistinctPhotos: () => ({ photos: 0, versions: 0 }),
  idChunks: (ids: string[]) => [ids],
  readPhotoCountRows: vi.fn(async () => []),
}));

import { resolveRecap } from "./payload";
import { mintGalleryAuthToken } from "@/lib/gallery/password-cookie";

const share = {
  id: "share-1",
  slug: "abc",
  is_active: true,
  event_id: "ev-1",
  expires_at: null,
  share_type: "full",
  image_ids: null,
  section_id: null,
  password_hash: "hash-v1",
  custom_message: null,
};

describe("resolveRecap: the password gate", () => {
  beforeEach(() => {
    vi.stubEnv("GALLERY_SESSION_SECRET", "recap-test-secret");
    h.db = fakeSupabase({
      shares: [share],
      events: [{ id: "ev-1", name: "Gala", event_date: null, user_id: null, settings: {}, recap: null, recap_fetched_at: null }],
      images: [],
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("stays locked with no cookie and with the bare share id", async () => {
    expect((await resolveRecap("abc", undefined, "https://app.test")).kind).toBe("locked");
    expect((await resolveRecap("abc", "share-1", "https://app.test")).kind).toBe("locked");
  });

  it("opens for the signed token minted under the current password", async () => {
    const token = mintGalleryAuthToken(share)!;
    const r = await resolveRecap("abc", token, "https://app.test", 4, false);
    expect(r.kind).toBe("ok");
  });
});

/**
 * The recap is the whole event's delivery report. A link TDP Books mailed to
 * one guest (slug `bk-…`, books-integration/marker.ts), and any link minted
 * from it, must not open it.
 */
describe("resolveRecap: a Books guest share has no recap", () => {
  const BOOKS_SLUG = "bk-0123456789abcdef";
  const sel = (over: Record<string, unknown>) => ({
    ...share,
    share_type: "selection",
    image_ids: ["img-1"],
    password_hash: null,
    parent_share_id: null,
    ...over,
  });

  beforeEach(() => {
    vi.stubEnv("GALLERY_SESSION_SECRET", "recap-test-secret");
    h.db = fakeSupabase({
      shares: [
        sel({ id: "books", slug: BOOKS_SLUG }),
        sel({ id: "books-locked", slug: "bk-fedcba9876543210", password_hash: "hash-v1" }),
        sel({ id: "books-child", slug: "childchild", parent_share_id: "books" }),
        sel({ id: "owner-sel", slug: "ownerselec" }),
        sel({ id: "owner-child", slug: "ownerchild", parent_share_id: "owner-sel" }),
      ],
      events: [{ id: "ev-1", name: "Gala", event_date: null, user_id: null, settings: {}, recap: null, recap_fetched_at: null }],
      images: [],
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is gone for the Books share, without reading the event", async () => {
    expect(await resolveRecap(BOOKS_SLUG, undefined, "https://app.test", 4, false)).toEqual({ kind: "gone", status: 404 });
    expect(h.db!.calls.some((c) => c.table === "events")).toBe(false);
  });

  it("is gone, not locked, for a password-protected Books share (a locked answer names the event)", async () => {
    expect(await resolveRecap("bk-fedcba9876543210", undefined, "https://app.test", 4, false)).toEqual({
      kind: "gone",
      status: 404,
    });
  });

  it("is gone for a link a guest minted from the Books share", async () => {
    expect(await resolveRecap("childchild", undefined, "https://app.test", 4, false)).toEqual({ kind: "gone", status: 404 });
  });

  it("still opens for an owner's selection share and a link minted from one", async () => {
    expect((await resolveRecap("ownerselec", undefined, "https://app.test", 4, false)).kind).toBe("ok");
    expect((await resolveRecap("ownerchild", undefined, "https://app.test", 4, false)).kind).toBe("ok");
  });
});
