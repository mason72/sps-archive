import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * Existence oracles (pilot LOW + sweep, 2026-11-29). Each route below used to
 * answer another account's id differently from an id that does not exist
 * (403 vs 404, or "Event not found" vs "Section not found"), so any signed-in
 * account could confirm which ids exist elsewhere. Every route must now give
 * the two cases the SAME status and body. Adding a route that looks a
 * resource up by id? Add it here.
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
  sync: vi.fn(async (_supabase: unknown, _ids: string[]) => ({ failed: [] as string[] })),
}));

vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () => ({ user: { id: "me" }, supabase: h.db!.client, error: null }),
}));
vi.mock("@/lib/site/membership", () => ({ syncSitePublication: h.sync }));
vi.mock("@/lib/site/revalidate", () => ({ scheduleSiteRevalidate: vi.fn() }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/cover/pool", () => ({ coverRasterStatus: vi.fn(async () => "fresh") }));
vi.mock("@/lib/r2/client", () => ({ getPresignedDownloadUrl: vi.fn(), getThumbnailKey: vi.fn() }));
vi.mock("@/lib/thumbnails/generate", () => ({ generateThumbnails: vi.fn() }));
vi.mock("@/lib/inngest/client", () => ({ inngest: { send: vi.fn() } }));

import { GET as processingStatus } from "./events/[eventId]/processing-status/route";
import { GET as shareReadiness } from "./events/[eventId]/share-readiness/route";
import {
  GET as sectionImagesGet,
  POST as sectionImagesPost,
  DELETE as sectionImagesDelete,
} from "./sections/[sectionId]/images/route";
import { PUT as sectionReorder } from "./sections/[sectionId]/images/reorder/route";
import { POST as checkDuplicates } from "./sections/[sectionId]/check-duplicates/route";
import { POST as regenerateThumbnail } from "./images/[imageId]/regenerate-thumbnail/route";

const MINE_IMG = "11111111-1111-4111-8111-111111111111";
const THEIR_IMG = "22222222-2222-4222-8222-222222222222";

function seed() {
  return fakeSupabase({
    events: [
      { id: "ev-mine", user_id: "me", settings: {} },
      { id: "ev-theirs", user_id: "them", settings: {} },
    ],
    sections: [
      { id: "sec-mine", event_id: "ev-mine", name: "Mine", site_scene_key: "booth", locked: false },
      { id: "sec-theirs", event_id: "ev-theirs", name: "Theirs", site_scene_key: null, locked: false },
    ],
    images: [
      { id: MINE_IMG, event_id: "ev-mine", r2_key: "a.jpg", events: { user_id: "me" } },
      { id: THEIR_IMG, event_id: "ev-theirs", r2_key: "b.jpg", events: { user_id: "them" } },
    ],
    section_images: [{ section_id: "sec-mine", image_id: MINE_IMG, sort_order: 0 }],
  });
}

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const CASES: { name: string; handler: Handler; param: string; foreign: string; method: string; body?: unknown }[] = [
  { name: "GET events/[eventId]/processing-status", handler: processingStatus as unknown as Handler, param: "eventId", foreign: "ev-theirs", method: "GET" },
  { name: "GET events/[eventId]/share-readiness", handler: shareReadiness as unknown as Handler, param: "eventId", foreign: "ev-theirs", method: "GET" },
  { name: "GET sections/[sectionId]/images", handler: sectionImagesGet as unknown as Handler, param: "sectionId", foreign: "sec-theirs", method: "GET" },
  { name: "POST sections/[sectionId]/images", handler: sectionImagesPost as unknown as Handler, param: "sectionId", foreign: "sec-theirs", method: "POST", body: { imageIds: [MINE_IMG] } },
  { name: "DELETE sections/[sectionId]/images", handler: sectionImagesDelete as unknown as Handler, param: "sectionId", foreign: "sec-theirs", method: "DELETE", body: { imageIds: [MINE_IMG] } },
  { name: "PUT sections/[sectionId]/images/reorder", handler: sectionReorder as unknown as Handler, param: "sectionId", foreign: "sec-theirs", method: "PUT", body: { imageIds: [MINE_IMG] } },
  { name: "POST sections/[sectionId]/check-duplicates", handler: checkDuplicates as unknown as Handler, param: "sectionId", foreign: "sec-theirs", method: "POST", body: { filenames: ["a.jpg"] } },
  { name: "POST images/[imageId]/regenerate-thumbnail", handler: regenerateThumbnail as unknown as Handler, param: "imageId", foreign: THEIR_IMG, method: "POST" },
];

async function call(c: (typeof CASES)[number], id: string) {
  const req = new NextRequest(`https://app.pixeltrunk.com/api/x/${id}`, {
    method: c.method,
    body: c.body === undefined ? undefined : JSON.stringify(c.body),
  });
  const res = await c.handler(req, { params: Promise.resolve({ [c.param]: id }) });
  return { status: res.status, body: await res.json() };
}

describe("not yours = not found", () => {
  beforeEach(() => {
    h.db = seed();
    h.sync.mockClear();
  });

  for (const c of CASES) {
    it(`${c.name} answers a foreign id exactly like a missing one`, async () => {
      const missing = await call(c, c.param === "imageId" ? "33333333-3333-4333-8333-333333333333" : "does-not-exist");
      const foreign = await call(c, c.foreign);
      expect(missing.status).toBe(404);
      expect(foreign).toEqual(missing);
    });
  }
});

describe("DELETE sections/[sectionId]/images: the site sync sees only the caller's photos", () => {
  beforeEach(() => {
    h.db = seed();
    h.sync.mockClear();
  });

  it("drops a foreign image id before the sync", async () => {
    const req = new NextRequest("https://app.pixeltrunk.com/api/sections/sec-mine/images", {
      method: "DELETE",
      body: JSON.stringify({ imageIds: [MINE_IMG, THEIR_IMG] }),
    });
    const res = await sectionImagesDelete(req, { params: Promise.resolve({ sectionId: "sec-mine" }) });
    expect(res.status).toBe(200);
    expect(h.sync).toHaveBeenCalledTimes(1);
    expect(h.sync.mock.calls[0][1]).toEqual([MINE_IMG]);
  });

  it("skips the sync when nothing named is the caller's", async () => {
    const req = new NextRequest("https://app.pixeltrunk.com/api/sections/sec-mine/images", {
      method: "DELETE",
      body: JSON.stringify({ imageIds: [THEIR_IMG] }),
    });
    await sectionImagesDelete(req, { params: Promise.resolve({ sectionId: "sec-mine" }) });
    expect(h.sync).not.toHaveBeenCalled();
  });
});
