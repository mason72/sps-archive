import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Hermetic guest-payload test. The point of interest is share SCOPE: a share
 * type no reader knows how to narrow ("section", "person") must serve nothing
 * rather than the whole event, and it must not even reach the images table.
 *
 * Every assertion below is paired with a full-share control — a 404 test on a
 * harness that 404s everything would prove nothing.
 */

type QueryOp = { fn: string; args: unknown[] };

const db = {
  /** Row returned for .from("shares"). */
  share: null as Record<string, unknown> | null,
  /** Every table touched, in order. */
  tables: [] as string[],
  /**
   * Every query issued, in order, with its own ops. A table can be read more
   * than once (the image page loop, then the faces probe for selfie search),
   * so a per-table map would let the later read hide the earlier one.
   */
  queries: [] as { table: string; ops: QueryOp[] }[],
  /** Extra image rows linked to no section (a cover upload, or a lost photo). */
  extraImages: [] as Record<string, unknown>[],
  /** Section rows and links, when a test needs more than the one default. */
  sections: null as Record<string, unknown>[] | null,
  links: null as { section_id: string; image_id: string }[] | null,
  /** Every rpc() call by name: increment_share_views is a counted view. */
  rpcs: [] as string[],
};

const IMAGE_ROWS = [
  {
    id: "img-1",
    r2_key: "events/e1/img-1.jpg",
    original_filename: "DSC_0001.jpg",
    parsed_name: null,
    width: 4000,
    height: 3000,
    aesthetic_score: 0.8,
    taken_at: null,
    dominant_color: "#aabbcc",
    media_type: "image",
    focal_x: null,
    focal_y: null,
  },
];

function resolveQuery(table: string, ops: QueryOp[]) {
  const isSingle = ops.some((o) => o.fn === "single" || o.fn === "maybeSingle");
  if (table === "shares") {
    return db.share
      ? { data: db.share, error: null }
      : { data: null, error: { message: "not found" } };
  }
  if (table === "events") {
    return {
      // user_id null keeps branding/activity-log out of this test's way.
      data: { name: "Test Event", event_date: null, user_id: null, settings: {} },
      error: null,
    };
  }
  if (table === "images") {
    // A head count (select("id", { count: "exact", head: true })) answers with
    // the number of rows the first page serves; the reader only asks for one
    // when that page comes back full.
    const select = ops.find((o) => o.fn === "select");
    if ((select?.args[1] as { count?: string } | undefined)?.count) {
      return { data: null, error: null, count: IMAGE_ROWS.length + db.extraImages.length };
    }
    // Paginated loop: rows on the first page, empty after, or the loop spins.
    const range = ops.find((o) => o.fn === "range");
    const offset = (range?.args[0] as number) ?? 0;
    return { data: offset === 0 ? [...IMAGE_ROWS, ...db.extraImages] : [], error: null };
  }
  if (table === "sections") {
    if (db.sections) return { data: db.sections, error: null };
    return {
      data: [{ id: "sec-1", name: "Everyone", description: null, sort_mode: null, sort_seed: null }],
      error: null,
    };
  }
  if (table === "section_images") {
    // img-1 is in the one section; rows in db.extraImages are linked nowhere.
    const range = ops.find((o) => o.fn === "range");
    const offset = (range?.args[0] as number) ?? 0;
    return {
      data: offset === 0 ? (db.links ?? [{ section_id: "sec-1", image_id: "img-1" }]) : [],
      error: null,
    };
  }
  return { data: isSingle ? null : [], error: null };
}

/**
 * Each from() gets its own builder that closes over ITS ops array and returns
 * ITSELF from every chained call. Nothing is shared at module scope, so two
 * builders alive at once (a future Promise.all of two queries) stay separate
 * instead of silently cross-wiring their recorded ops.
 */
function makeBuilder(table: string) {
  const ops: QueryOp[] = [];
  db.queries.push({ table, ops });
  const self: Record<string, unknown> = {};
  const proxy: unknown = new Proxy(self, {
    get(_target, prop) {
      const name = String(prop);
      // The route awaits some builders directly (paginated selects) and calls
      // .single() on others — support both.
      if (name === "then") {
        return (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          Promise.resolve(resolveQuery(table, ops)).then(onFulfilled, onRejected);
      }
      if (name === "single" || name === "maybeSingle") {
        return async () => {
          ops.push({ fn: name, args: [] });
          return resolveQuery(table, ops);
        };
      }
      return (...args: unknown[]) => {
        ops.push({ fn: name, args });
        return proxy;
      };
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
    rpc: async (name: string) => {
      db.rpcs.push(name);
      return { data: null, error: null };
    },
  }),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  // after() needs a request scope that vitest has no way to provide, so the
  // deferred work runs at once; it starts synchronously, which is all the
  // view-count test reads.
  return { ...actual, after: (fn: () => unknown) => void fn() };
});

vi.mock("@/lib/r2/client", () => ({
  getPresignedDownloadUrl: async (key: string) => `https://r2.test/${key}`,
  getCachedThumbnailUrl: async (key: string) => `https://r2.test/${key}`,
  getCachedDownloadUrl: async (key: string) => `https://r2.test/${key}`,
  getThumbnailKey: (key: string) => `thumb/${key}`,
  getDisplayKey: (key: string) => `display/${key}`,
}));

vi.mock("@/lib/cover/payload", () => ({
  coverGalleryFields: async () => ({ coverEnabled: false }),
}));

vi.mock("@/lib/analytics/log", () => ({ logActivity: () => {} }));

import { GET } from "./route";

const baseShare = {
  id: "share-1",
  event_id: "event-1",
  slug: "abc123",
  is_active: true,
  expires_at: null,
  password_hash: null,
  custom_message: null,
  allow_download: true,
  allow_favorites: true,
  require_pin_bulk: false,
  require_pin_individual: false,
  share_type: "full",
  image_ids: null as string[] | null,
};

const call = (query = "") =>
  GET(new NextRequest(`https://app.test/api/gallery/abc123${query}`), {
    params: Promise.resolve({ slug: "abc123" }),
  });

describe("GET /api/gallery/[slug] — share scope", () => {
  beforeEach(() => {
    db.share = null;
    db.tables = [];
    db.queries = [];
    db.extraImages = [];
    db.sections = null;
    db.links = null;
    db.rpcs = [];
  });

  it("offers selfie search on an owner's share, never on a Books guest share (its routes answer 403)", async () => {
    const selfie = async (slug: string, share: Record<string, unknown>) => {
      db.share = share;
      const res = await GET(new NextRequest(`https://app.test/api/gallery/${slug}`), {
        params: Promise.resolve({ slug }),
      });
      expect(res.status).toBe(200);
      return (await res.json()).settings.selfieSearch;
    };
    const picked = { ...baseShare, share_type: "selection", image_ids: ["img-1"] };
    // Control: same event, same photos, an owner's link.
    expect(await selfie("abc123", { ...picked })).toBe(true);
    expect(await selfie("bk-0123456789abcdef", { ...picked, slug: "bk-0123456789abcdef" })).toBe(false);
  });

  it("serves the event's images for a full share", async () => {
    db.share = { ...baseShare };
    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.images).toHaveLength(1);
    expect(body.images[0].id).toBe("img-1");
  });

  it("never puts a download URL in the payload, even when downloads are allowed", async () => {
    // Downloads are signed at the click by /image-download, behind the same
    // gates; the payload carries only what the grid and lightbox display
    // (lesson 199).
    db.share = { ...baseShare, allow_download: true };
    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.allowDownload).toBe(true);
    expect(body.images[0].originalUrl).toBeTruthy();
    expect(body.images[0]).not.toHaveProperty("downloadUrl");
  });

  it("ends every photo page's order on id, so offset paging cannot skip a photo", async () => {
    db.share = { ...baseShare };
    await call();
    const pageReads = db.queries.filter(
      (q) => q.table === "images" && q.ops.some((o) => o.fn === "range")
    );
    expect(pageReads.length).toBeGreaterThan(0);
    for (const q of pageReads) {
      const orders = q.ops.filter((o) => o.fn === "order");
      expect(orders[orders.length - 1]?.args[0]).toBe("id");
    }
  });

  it("never serves a cover upload (a client logo, lesson 184)", async () => {
    // The old route hid a cover row only while it was the CURRENT photo cover,
    // so a mosaic cover's logo and every replaced cover reached "All".
    db.share = { ...baseShare };
    db.extraImages = [
      { ...IMAGE_ROWS[0], id: "logo-1", original_filename: "LogoColor.png", is_cover_upload: true },
    ];
    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.images.map((i: { id: string }) => i.id)).toEqual(["img-1"]);
  });

  it("still serves a real photo that lost its section link", async () => {
    // Why the rule is a MARK and not "no section link": a photo can lose its
    // last link to a bug (a big section delete, a failed move). It must stay
    // visible and fixable, not vanish as if it were a logo.
    db.share = { ...baseShare };
    db.extraImages = [{ ...IMAGE_ROWS[0], id: "lost-1", is_cover_upload: false }];
    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.images.map((i: { id: string }) => i.id).sort()).toEqual(["img-1", "lost-1"]);
    expect(body.sections[0].imageIds).toEqual(["img-1"]);
  });

  it("serves nothing for a section share, and never reads images", async () => {
    db.share = { ...baseShare, share_type: "section" };
    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.images).toBeUndefined();
    // The whole point: no unfiltered whole-event query is even issued.
    expect(db.tables).not.toContain("images");
  });

  it("serves nothing for a person share", async () => {
    db.share = { ...baseShare, share_type: "person", image_ids: ["img-1"] };
    const res = await call();

    expect(res.status).toBe(404);
    expect(db.tables).not.toContain("images");
  });

  it("narrows a selection share to its own image ids", async () => {
    db.share = { ...baseShare, share_type: "selection", image_ids: ["img-1"] };
    const res = await call();

    expect(res.status).toBe(200);
    // The image page read is the paged one (it carries .range()); other
    // images queries, like the faces probe, answer yes/no and serve no rows.
    const pageReads = db.queries.filter(
      (q) => q.table === "images" && q.ops.some((o) => o.fn === "range")
    );
    expect(pageReads.length).toBeGreaterThan(0);
    for (const q of pageReads) {
      expect(q.ops.find((o) => o.fn === "in")?.args).toEqual(["id", ["img-1"]]);
    }
  });

  it("narrows the COUNT of a selection share too, not just its pages", async () => {
    // A full first page makes the reader count the rest. An unnarrowed count
    // would size the fan-out from photos the share cannot serve, and tell a
    // guest how many photos the whole event holds.
    db.share = { ...baseShare, share_type: "selection", image_ids: ["img-1"] };
    db.extraImages = Array.from({ length: 999 }, (_, k) => ({
      ...IMAGE_ROWS[0],
      id: `extra-${k}`,
    }));
    const res = await call();

    expect(res.status).toBe(200);
    const countReads = db.queries.filter(
      (q) =>
        q.table === "images" &&
        q.ops.some(
          (o) => o.fn === "select" && (o.args[1] as { count?: string } | undefined)?.count
        )
    );
    expect(countReads).toHaveLength(1);
    expect(countReads[0].ops.find((o) => o.fn === "in")?.args).toEqual(["id", ["img-1"]]);
  });

  it("serves nothing for a selection share with an empty id list", async () => {
    db.share = { ...baseShare, share_type: "selection", image_ids: [] };
    const res = await call();

    expect(res.status).toBe(404);
    expect(db.tables).not.toContain("images");
  });
});

describe("GET /api/gallery/[slug] — first screen, then the rest", () => {
  // 900 photos: a 10-photo landing section, then an 890-photo one.
  const big = () => {
    db.share = { ...baseShare };
    db.extraImages = Array.from({ length: 899 }, (_, k) => ({
      ...IMAGE_ROWS[0],
      id: `x-${k}`,
      original_filename: `DSC_${String(k + 2).padStart(4, "0")}.jpg`,
    }));
    const ids = ["img-1", ...db.extraImages.map((r) => r.id as string)];
    db.sections = [
      { id: "sec-a", name: "A", description: null, sort_mode: null, sort_seed: null },
      { id: "sec-b", name: "B", description: null, sort_mode: null, sort_seed: null },
    ];
    db.links = ids.map((id, i) => ({ section_id: i < 10 ? "sec-a" : "sec-b", image_id: id }));
    return ids;
  };

  beforeEach(() => {
    db.share = null;
    db.tables = [];
    db.queries = [];
    db.extraImages = [];
    db.sections = null;
    db.links = null;
    db.rpcs = [];
  });

  it("sends only the landing section on ?part=first, with every section id", async () => {
    const ids = big();
    const body = await (await call("?part=first")).json();

    expect(body.partial).toEqual({ imageCount: 900 });
    expect(body.images.map((i: { id: string }) => i.id)).toEqual(ids.slice(0, 10));
    expect(body.sections.map((s: { imageIds: string[] }) => s.imageIds.length)).toEqual([10, 890]);
  });

  it("sends every photo, unmarked, on ?part=rest and on a plain request", async () => {
    big();
    for (const query of ["?part=rest", ""]) {
      const body = await (await call(query)).json();
      expect(body.partial).toBeUndefined();
      expect(body.images).toHaveLength(900);
    }
  });

  it("counts one view per visit: the first part, never the rest", async () => {
    big();
    await call("?part=first");
    expect(db.rpcs).toEqual(["increment_share_views"]);
    await call("?part=rest");
    expect(db.rpcs).toEqual(["increment_share_views"]);
    // Control: a plain load (an older page) is still a view.
    await call();
    expect(db.rpcs).toEqual(["increment_share_views", "increment_share_views"]);
  });

  it("never splits a selection share", async () => {
    // A selection share carries no sections, so a first part would have no
    // landing section to hold and nothing to wait on.
    const ids = big();
    db.share = { ...baseShare, share_type: "selection", image_ids: ids };
    const body = await (await call("?part=first")).json();

    expect(body.partial).toBeUndefined();
    expect(body.images).toHaveLength(900);
  });

  it("sends a small gallery whole even when asked for the first part", async () => {
    db.share = { ...baseShare };
    const body = await (await call("?part=first")).json();

    expect(body.partial).toBeUndefined();
    expect(body.images).toHaveLength(1);
  });
});

describe("GET /api/gallery/[slug] — the password cookie", () => {
  const callWithCookie = (cookie: string) =>
    GET(
      new NextRequest("https://app.test/api/gallery/abc123", {
        headers: { cookie: `gallery_auth_abc123=${cookie}` },
      }),
      { params: Promise.resolve({ slug: "abc123" }) }
    );

  beforeEach(() => {
    db.share = null;
    db.tables = [];
    db.queries = [];
    db.extraImages = [];
    db.sections = null;
    db.links = null;
    db.rpcs = [];
    vi.stubEnv("GALLERY_SESSION_SECRET", "gallery-route-test");
  });

  it("stays locked for a cookie that holds the bare share id (the old value)", async () => {
    db.share = { ...baseShare, password_hash: "hash-v1" };
    const body = await (await callWithCookie("share-1")).json();
    expect(body.requiresAuth).toBe(true);
    expect(body.images).toBeUndefined();
  });

  it("opens for the signed token, and locks again once the password changes", async () => {
    const { mintGalleryAuthToken } = await import("@/lib/gallery/password-cookie");
    const token = mintGalleryAuthToken({ id: "share-1", password_hash: "hash-v1" })!;
    db.share = { ...baseShare, password_hash: "hash-v1" };
    const open = await (await callWithCookie(token)).json();
    expect(open.requiresAuth).toBeUndefined();
    expect(open.images).toHaveLength(1);

    db.share = { ...baseShare, password_hash: "hash-v2" };
    const relocked = await (await callWithCookie(token)).json();
    expect(relocked.requiresAuth).toBe(true);
  });
});
