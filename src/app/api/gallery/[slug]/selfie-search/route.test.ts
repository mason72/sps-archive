import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { fakeSupabase } from "@/lib/testing/fake-supabase";

/**
 * Two rules of the guest selfie search that are about what a SHARE may learn:
 *  - a share of hand-picked photos never hears "we recognised someone" unless
 *    that someone is in its photos;
 *  - a link TDP Books mailed to one guest (and any link minted from it) has no
 *    selfie search at all, and no warm-up of the detector either.
 */
const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof import("@/lib/testing/fake-supabase").fakeSupabase> | null,
  match: { imageIds: [] as string[], matchedPerson: false, noFace: false },
}));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => h.db!.client }));
vi.mock("@/lib/security/rate-limit", () => ({ checkAuthRateLimit: vi.fn(async () => true), clientIp: () => "203.0.113.9" }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/faces/selfie-availability", () => ({
  selfieSearchAvailable: vi.fn(async () => true),
  detectorRecentlyUsed: vi.fn(async () => false),
}));
vi.mock("@/lib/faces/selfie-match", () => ({ matchSelfie: vi.fn(async () => h.match) }));
vi.mock("@/lib/crew-faces/store", () => ({ warmFaceDetector: vi.fn(async () => ({ ok: true, seconds: 1 })) }));

import { POST } from "./route";
import { POST as WARM } from "./warm/route";
import { matchSelfie } from "@/lib/faces/selfie-match";
import { warmFaceDetector } from "@/lib/crew-faces/store";
import { checkAuthRateLimit } from "@/lib/security/rate-limit";
import { reportSystemError } from "@/lib/monitoring/report";

const BOOKS_SLUG = "bk-0123456789abcdef";
const row = (over: Record<string, unknown>) => ({
  is_active: true,
  event_id: "ev-1",
  expires_at: null,
  password_hash: null,
  share_type: "selection",
  image_ids: ["img-1", "img-2"],
  parent_share_id: null,
  ...over,
});

type Handler = (request: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>;
const call = (handler: Handler, slug: string) =>
  handler(
    new NextRequest(`https://app.test/api/gallery/${slug}/selfie-search`, {
      method: "POST",
      body: JSON.stringify({ imageBase64: "aGVsbG8=" }),
    }),
    { params: Promise.resolve({ slug }) }
  );

beforeEach(() => {
  process.env.MODAL_AI_SELFIE_URL = "https://modal.test/selfie";
  h.match = { imageIds: [], matchedPerson: false, noFace: false };
  h.db = fakeSupabase({
    shares: [
      row({ id: "full", slug: "fullshare1", share_type: "full", image_ids: null }),
      row({ id: "owner-sel", slug: "ownerselec" }),
      row({ id: "owner-child", slug: "ownerchild", parent_share_id: "owner-sel" }),
      row({ id: "books", slug: BOOKS_SLUG }),
      row({ id: "books-child", slug: "childchild", parent_share_id: "books", image_ids: ["img-1"] }),
    ],
    events: [{ id: "ev-1", user_id: "owner-1", settings: {} }],
  });
  vi.mocked(matchSelfie).mockClear();
  vi.mocked(warmFaceDetector).mockClear();
  vi.mocked(checkAuthRateLimit).mockClear();
  vi.mocked(reportSystemError).mockClear();
});

describe("POST /api/gallery/[slug]/selfie-search: matchedPerson on a hand-picked share", () => {
  it("does not say a person was recognised when none of their photos are in the share", async () => {
    h.match = { imageIds: ["img-7", "img-8"], matchedPerson: true, noFace: false };
    const res = await call(POST, "ownerselec");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [], matchedPerson: false });
  });

  it("says so when the match is inside the share, with only the share's photos", async () => {
    h.match = { imageIds: ["img-2", "img-7"], matchedPerson: true, noFace: false };
    expect(await (await call(POST, "ownerselec")).json()).toEqual({ results: ["img-2"], matchedPerson: true });
  });

  it("never turns a non-match into a match", async () => {
    h.match = { imageIds: ["img-2"], matchedPerson: false, noFace: false };
    expect(await (await call(POST, "ownerselec")).json()).toEqual({ results: ["img-2"], matchedPerson: false });
  });

  it("leaves a whole-event share as it was", async () => {
    h.match = { imageIds: ["img-7"], matchedPerson: true, noFace: false };
    expect(await (await call(POST, "fullshare1")).json()).toEqual({ results: ["img-7"], matchedPerson: true });
    h.match = { imageIds: [], matchedPerson: true, noFace: false };
    expect(await (await call(POST, "fullshare1")).json()).toEqual({ results: [], matchedPerson: true });
  });
});

describe("selfie search is shut for a Books guest share", () => {
  it.each([
    ["the Books share", BOOKS_SLUG],
    ["a link minted from it", "childchild"],
  ])("search answers 403 for %s, before the rate limit and the GPU", async (_name, slug) => {
    h.match = { imageIds: ["img-1"], matchedPerson: true, noFace: false };
    const res = await call(POST, slug);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Selfie search is not available" });
    expect(matchSelfie).not.toHaveBeenCalled();
    expect(checkAuthRateLimit).not.toHaveBeenCalled();
    expect(reportSystemError).not.toHaveBeenCalled();
  });

  it.each([
    ["the Books share", BOOKS_SLUG],
    ["a link minted from it", "childchild"],
  ])("warm answers 403 for %s and does not wake the detector", async (_name, slug) => {
    const res = await call(WARM, slug);
    expect(res.status).toBe(403);
    expect(warmFaceDetector).not.toHaveBeenCalled();
    expect(checkAuthRateLimit).not.toHaveBeenCalled();
  });

  it("an owner's selection share, and a link minted from one, still search and warm", async () => {
    h.match = { imageIds: ["img-1"], matchedPerson: true, noFace: false };
    for (const slug of ["ownerselec", "ownerchild"]) {
      const res = await call(POST, slug);
      expect(res.status, slug).toBe(200);
      expect(await res.json()).toEqual({ results: ["img-1"], matchedPerson: true });
    }
    expect((await call(WARM, "ownerselec")).status).toBe(200);
    expect(warmFaceDetector).toHaveBeenCalledTimes(1);
  });
});
