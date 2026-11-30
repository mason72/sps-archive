import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * DELETE "remove from website" used to read EVERY account's website sections
 * (no owner filter), report how many of them were locked, and unlink from all
 * of them. Now it only sees the caller's own (pilot LOW, 2026-11-29).
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
}));

vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () => ({ user: { id: "owner-a" }, supabase: h.db!.client, error: null }),
}));
vi.mock("@/lib/site/membership", () => ({ syncSitePublication: vi.fn(async () => ({ failed: [] })) }));
vi.mock("@/lib/site/gallery", () => ({
  getWebsiteSection: vi.fn(),
  WebsiteGalleryNotYoursError: class extends Error {},
  WEBSITE_EVENT_SLUG: "tdp-website",
}));

import { DELETE } from "./route";

const IMG_A = "11111111-1111-4111-8111-111111111111";

function seed() {
  return fakeSupabase({
    images: [{ id: IMG_A, event_id: "ev-a", events: { user_id: "owner-a" } }],
    sections: [
      { id: "sec-a", locked: false, site_scene_key: "booth", events: { user_id: "owner-a" } },
      { id: "sec-b", locked: false, site_scene_key: "booth", events: { user_id: "owner-b" } },
      { id: "sec-b-locked", locked: true, site_scene_key: "booth", events: { user_id: "owner-b" } },
    ],
    section_images: [
      { section_id: "sec-a", image_id: IMG_A },
      // A link in another account's website section (should never exist, but
      // the route must not reach into it either way).
      { section_id: "sec-b", image_id: IMG_A },
    ],
  });
}

const req = (body: unknown) =>
  new NextRequest("https://app.pixeltrunk.com/api/site/gallery", { method: "DELETE", body: JSON.stringify(body) });

describe("DELETE /api/site/gallery", () => {
  beforeEach(() => {
    h.db = seed();
  });

  it("unlinks from the caller's website sections only", async () => {
    const res = await DELETE(req({ imageIds: [IMG_A] }));
    expect(res.status).toBe(200);
    expect(h.db!.tables.section_images).toEqual([{ section_id: "sec-b", image_id: IMG_A }]);
  });

  it("does not report another account's locked sections", async () => {
    const body = await (await DELETE(req({ imageIds: [IMG_A] }))).json();
    expect(body.lockedSectionsSkipped).toBe(0);
  });

  it("asked for the owner filter on the sections read", async () => {
    await DELETE(req({ imageIds: [IMG_A] }));
    const read = h.db!.calls.find((c) => c.table === "sections" && c.op === "select")!;
    expect(read.filters).toContainEqual({ fn: "eq", args: ["events.user_id", "owner-a"] });
  });
});
