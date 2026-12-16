import { describe, it, expect, vi, beforeEach } from "vitest";

// Scout booth reels (2026-12-15). unpublishPostcard removes only the RECORDED target, so the record
// must name a scene before the photo joins it. Otherwise a publish that fails after the membership
// change (a failed website copy, or Scout's call timing out) leaves the photo public with nothing on
// record, and Scout's later DELETE answers 200 while the photo stays on the site.

const sync = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/site/gallery", async (orig) => ({
  ...(await orig<typeof import("@/lib/site/gallery")>()),
  getWebsiteSection: async (_db: unknown, _owner: string, scene: string) => ({ sectionId: `sec:${scene}` }),
}));
vi.mock("@/lib/site/membership", () => ({
  syncSitePublication: async () => ({ failed: sync.fail ? ["img-1"] : [] }),
}));

import { publishPostcard, unpublishPostcard } from "./store";

type Op = { table: string; op: string; values?: Record<string, unknown>; filters: Record<string, unknown> };

/** Just enough of the Supabase builder for publish/unpublish, with real section membership. */
function fakeDb(link: Record<string, unknown>) {
  const ops: Op[] = [];
  const members = new Set<string>(); // "section|image"
  const rows: Record<string, (f: Record<string, unknown>) => unknown> = {
    scout_postcard_links: () => ({ ...link }),
    images: () => ({ id: "img-1", processing_status: "complete", thumbnail_generated: true }),
    events: () => ({ user_id: "owner-1" }),
    sections: (f) => ({ id: f.id, name: String(f.id), locked: false }),
    section_images: () => [],
  };
  const from = (table: string) => {
    const q: Op = { table, op: "select", filters: {} };
    const run = () => {
      if (q.op === "update" && table === "scout_postcard_links") Object.assign(link, q.values);
      if (q.op === "upsert" && table === "section_images") members.add(`${q.values!.section_id}|${q.values!.image_id}`);
      if (q.op === "delete" && table === "section_images") members.delete(`${q.filters.section_id}|${q.filters.image_id}`);
      if (q.op !== "select") ops.push({ ...q, values: q.values && { ...q.values } });
      return { data: q.op === "select" ? rows[table](q.filters) : null, error: null };
    };
    const b: Record<string, unknown> = {
      select: () => b, order: () => b, limit: () => b,
      eq: (k: string, v: unknown) => { q.filters[k] = v; return b; },
      update: (v: Record<string, unknown>) => { q.op = "update"; q.values = v; return b; },
      upsert: (v: Record<string, unknown>) => { q.op = "upsert"; q.values = v; return b; },
      delete: () => { q.op = "delete"; return b; },
      maybeSingle: async () => run(), single: async () => run(),
      then: (res: (r: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    };
    return b;
  };
  return { db: { from } as never, ops, members, link };
}

const base = { postcard_id: "pc-1", image_id: "img-1", published_target: null as string | null, published_at: null };

describe("publishPostcard records the target before the photo joins it", () => {
  beforeEach(() => { sync.fail = false; });

  it("a publish that fails after joining still leaves a record a DELETE can act on", async () => {
    const f = fakeDb({ ...base });
    sync.fail = true;
    await expect(publishPostcard(f.db, "pc-1", "bts/photo-booth")).rejects.toThrow(/website copy/);
    expect(f.members.has("sec:bts/photo-booth|img-1")).toBe(true); // it IS public now
    expect(f.link.published_target).toBe("bts/photo-booth"); // and the record says where
    const intent = f.ops.findIndex((o) => o.table === "scout_postcard_links" && o.op === "update");
    const join = f.ops.findIndex((o) => o.table === "section_images" && o.op === "upsert");
    expect(intent).toBeGreaterThanOrEqual(0);
    expect(intent).toBeLessThan(join);

    sync.fail = false;
    await unpublishPostcard(f.db, "pc-1");
    expect(f.members.size).toBe(0); // the take-down really took it down
  });

  it("a move that fails after joining the new reel is taken down from the new reel", async () => {
    const f = fakeDb({ ...base, published_target: "bts/anti-booth", published_at: "2026-12-01T00:00:00Z" });
    f.members.add("sec:bts/anti-booth|img-1");
    sync.fail = true;
    await expect(publishPostcard(f.db, "pc-1", "bts/headshot-booth")).rejects.toThrow();
    expect([...f.members]).toEqual(["sec:bts/headshot-booth|img-1"]);
    sync.fail = false;
    await unpublishPostcard(f.db, "pc-1");
    expect(f.members.size).toBe(0);
  });

  it("a clean publish ends with the target and a time on record", async () => {
    const f = fakeDb({ ...base });
    await publishPostcard(f.db, "pc-1", "bts/photo-booth");
    expect(f.link.published_target).toBe("bts/photo-booth");
    expect(f.link.published_at).toBeTruthy();
  });
});
