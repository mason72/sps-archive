import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * fav-thumb serves a real image, and its only authorization used to be "a
 * favorites row exists for this share." That row has two writers (the guest
 * endpoint and the photographer's Pick in /api/images/batch), so the reader
 * has to check the share's scope itself.
 */

const db = {
  share: null as Record<string, unknown> | null,
  /** image_id of the favorite row that exists, if any. */
  favoritedImageId: null as string | null,
  /** overlay_hash on the favorited photo's row. */
  overlayHash: null as string | null,
  /** The photo's gallery settings; "fail" makes the read error. */
  eventSettings: {} as Record<string, unknown> | "fail",
  tables: [] as string[],
};

const EVENT = "11111111-1111-4111-8111-111111111111";
const IMG = "22222222-2222-4222-8222-222222222222";
const HASH = "0123456789abcdef";
const liveSettings = {
  overlay: {
    enabled: true,
    mode: "band",
    anchor: "b",
    png: { key: `events/${EVENT}/branding/overlay.v1.png`, width: 1536, height: 1024 },
  },
};

function resolveQuery(table: string) {
  if (table === "shares") {
    return db.share ? { data: db.share, error: null } : { data: null, error: { message: "x" } };
  }
  if (table === "favorites") {
    return db.favoritedImageId
      ? {
          data: {
            image_id: db.favoritedImageId,
            images: {
              id: db.favoritedImageId,
              r2_key: `events/e1/${db.favoritedImageId}.jpg`,
              event_id: EVENT,
              media_type: "image",
              overlay_hash: db.overlayHash,
            },
          },
          error: null,
        }
      : { data: null, error: null };
  }
  if (table === "events") {
    return db.eventSettings === "fail"
      ? { data: null, error: { message: "timeout" } }
      : { data: { settings: db.eventSettings }, error: null };
  }
  return { data: null, error: null };
}

function makeBuilder(table: string) {
  const proxy: unknown = new Proxy({} as Record<string, unknown>, {
    get(_t, prop) {
      const name = String(prop);
      if (name === "then") {
        return (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
          Promise.resolve(resolveQuery(table)).then(onF, onR);
      }
      if (name === "single" || name === "maybeSingle") {
        return async () => resolveQuery(table);
      }
      return () => proxy;
    },
  });
  return proxy;
}

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      db.tables.push(table);
      return makeBuilder(table);
    },
  }),
}));

vi.mock("@/lib/r2/client", () => ({
  getPresignedDownloadUrl: async (key: string) => `https://r2.test/${key}`,
  getThumbnailKey: (key: string) => `thumb/${key}`,
  getDisplayKey: (key: string) => `display/${key}`,
  getWithheldDisplayKey: (key: string) => `withheld/${key}`,
}));

import { GET } from "./route";

const call = (imageId: string) =>
  GET(new NextRequest(`https://app.test/api/gallery/abc/fav-thumb/${imageId}`), {
    params: Promise.resolve({ slug: "abc", imageId }),
  });

const baseShare = {
  id: "share-1",
  expires_at: null,
  share_type: "full",
  image_ids: null as string[] | null,
};

describe("GET /api/gallery/[slug]/fav-thumb/[imageId]", () => {
  beforeEach(() => {
    db.share = null;
    db.favoritedImageId = null;
    db.overlayHash = null;
    db.eventSettings = {};
    db.tables = [];
  });

  it("serves a favorited image on a full share", async () => {
    db.share = { ...baseShare };
    db.favoritedImageId = "img-1";

    const res = await call("img-1");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("img-1");
  });

  it("serves a favorited image that is inside a selection share's scope", async () => {
    db.share = { ...baseShare, share_type: "selection", image_ids: ["img-1"] };
    db.favoritedImageId = "img-1";

    const res = await call("img-1");
    expect(res.status).toBe(302);
  });

  // The photographer's "Pick" can create a favorite row; before the scope
  // check, that row alone made the thumbnail public to anyone with the slug.
  it("refuses a favorited image OUTSIDE a selection share's scope", async () => {
    db.share = { ...baseShare, share_type: "selection", image_ids: ["img-1"] };
    db.favoritedImageId = "img-2";

    const res = await call("img-2");
    expect(res.status).toBe(404);
    // Rejected on the share alone — the favorite row is never consulted.
    expect(db.tables).not.toContain("favorites");
  });

  it("refuses everything on a section share", async () => {
    db.share = { ...baseShare, share_type: "section" };
    db.favoritedImageId = "img-1";

    const res = await call("img-1");
    expect(res.status).toBe(404);
    expect(db.tables).not.toContain("favorites");
  });

  it("still 404s a non-favorited image on a full share", async () => {
    db.share = { ...baseShare };
    db.favoritedImageId = null;

    const res = await call("img-1");
    expect(res.status).toBe(404);
  });

  // The URL needs only the slug, so it is a guest URL: with the gallery's
  // overlay live it must never hand out the clean thumbnail.
  describe("with the gallery's overlay live", () => {
    it("serves the branded 400px copy", async () => {
      db.share = { ...baseShare };
      db.favoritedImageId = IMG;
      db.overlayHash = HASH;
      db.eventSettings = liveSettings;

      const res = await call(IMG);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `https://r2.test/events/${EVENT}/branded/${HASH}/md/${IMG}.jpg`
      );
    });

    it("serves nothing for a photo with no branded copy yet", async () => {
      db.share = { ...baseShare };
      db.favoritedImageId = IMG;
      db.overlayHash = null;
      db.eventSettings = liveSettings;

      const res = await call(IMG);
      expect(res.status).toBe(404);
    });

    it("fails, not serves clean, when the gallery cannot be read", async () => {
      db.share = { ...baseShare };
      db.favoritedImageId = IMG;
      db.overlayHash = null;
      db.eventSettings = "fail";

      const res = await call(IMG);
      expect(res.status).toBe(500);
    });
  });
});
