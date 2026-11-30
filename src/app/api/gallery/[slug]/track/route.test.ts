import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * Anyone holding a gallery link can post here, and the row lands in the
 * photographer's engagement log. It used to log the body's shareId and
 * imageId verbatim, so a guest could plant other accounts' ids (or made-up
 * ones) in it (pilot sweep, 2026-11-29).
 */

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
  log: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => h.db!.client }));
vi.mock("@/lib/analytics/log", () => ({ logActivity: h.log }));

import { POST } from "./route";

const MINE = "11111111-1111-4111-8111-111111111111";
const OUTSIDE_SELECTION = "33333333-3333-4333-8333-333333333333";
const THEIRS = "22222222-2222-4222-8222-222222222222";
const OTHER_EVENT = "44444444-4444-4444-8444-444444444444";
const LINKED_IN = "55555555-5555-4555-8555-555555555555";

function seed(shareType: "full" | "selection") {
  return fakeSupabase({
    shares: [
      {
        id: "share-1",
        slug: "abc",
        is_active: true,
        event_id: "ev-1",
        share_type: shareType,
        image_ids: shareType === "selection" ? [MINE] : null,
      },
    ],
    events: [{ id: "ev-1", user_id: "owner" }],
    images: [
      { id: MINE, event_id: "ev-1", events: { user_id: "owner" } },
      { id: OUTSIDE_SELECTION, event_id: "ev-1", events: { user_id: "owner" } },
      { id: THEIRS, event_id: "ev-9", events: { user_id: "someone-else" } },
      { id: OTHER_EVENT, event_id: "ev-2", events: { user_id: "owner" } },
      { id: LINKED_IN, event_id: "ev-2", events: { user_id: "owner" } },
    ],
    section_images: [{ image_id: LINKED_IN, sections: { event_id: "ev-1" } }],
  });
}

const post = (body: unknown) =>
  POST(new NextRequest("https://app.pixeltrunk.com/api/gallery/abc/track", { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ slug: "abc" }),
  });

describe("POST /api/gallery/[slug]/track", () => {
  beforeEach(() => h.log.mockClear());

  it("logs the slug's share, never the body's shareId", async () => {
    h.db = seed("full");
    await post({ action: "image_view", imageId: MINE, shareId: "someone-elses-share" });
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share-1", imageId: MINE, userId: "owner" }));
  });

  it("drops an image the owner does not own", async () => {
    h.db = seed("full");
    await post({ action: "image_view", imageId: THEIRS });
    expect(h.log).not.toHaveBeenCalled();
  });

  it("drops an image outside a selection share", async () => {
    h.db = seed("selection");
    await post({ action: "image_download", imageId: OUTSIDE_SELECTION });
    expect(h.log).not.toHaveBeenCalled();
    await post({ action: "image_download", imageId: MINE });
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it("a full share logs its own photos and ones linked into its sections, not the owner's others", async () => {
    h.db = seed("full");
    await post({ action: "image_view", imageId: OTHER_EVENT });
    expect(h.log).not.toHaveBeenCalled();
    await post({ action: "image_view", imageId: LINKED_IN });
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ imageId: LINKED_IN }));
  });

  it("always answers 204", async () => {
    h.db = seed("full");
    expect((await post({ action: "image_view", imageId: THEIRS })).status).toBe(204);
  });
});
