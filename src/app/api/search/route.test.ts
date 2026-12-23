import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/** The archive's semantic search: the pictures, plus what the gallery notes add. */
const h = vi.hoisted(() => ({
  rpc: {} as Record<string, (signal?: AbortSignal) => Promise<{ data: unknown; error: unknown }>>,
  called: [] as string[],
  later: [] as (() => unknown)[],
  reports: [] as string[],
}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => unknown) => void h.later.push(fn),
}));
vi.mock("@/lib/monitoring/report", () => ({
  reportSystemError: async (context: string) => void h.reports.push(context),
}));
vi.mock("@/lib/ai-index/embed-text", () => ({ embedTexts: async () => [[0.1]] }));
vi.mock("@/lib/supabase/paged", () => ({ readAllRows: async () => [{ id: "e1" }, { id: "e2" }] }));
vi.mock("@/lib/sections/gallery-members", () => ({ coverUploadIdsAmong: async () => new Set() }));
vi.mock("@/lib/r2/client", () => ({ getThumbnailKey: (k: string) => k, getPresignedDownloadUrl: async (k: string) => k }));
vi.mock("@/lib/picks/resolve", () => ({ eventFacts: async () => new Map() }));
vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () => ({
    user: { id: "u1" },
    supabase: {
      from: () => {
        const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { id: "e1" }, error: null }) };
        return q;
      },
      rpc: (name: string) => {
        h.called.push(name);
        let signal: AbortSignal | undefined;
        const run = {
          abortSignal: (s: AbortSignal) => ((signal = s), run),
          then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => h.rpc[name](signal).then(ok, no),
        };
        return run;
      },
    },
  }),
}));

import { GET } from "./route";

const photo = (id: string, event = "e1") => ({
  id, event_id: event, filename: id, original_filename: `${id}.jpg`, r2_key: id, similarity: 0.15,
});
const PICTURES = "search_images_by_embedding";
const NOTES = "search_images_by_gallery_notes";
const search = async (extra = "") => {
  const res = await GET(new NextRequest(`https://x.test/api/search?type=semantic&q=overhead+snow${extra}`));
  const body = await res.json();
  return { status: res.status, ids: (body.results ?? []).map((r: { id: string }) => r.id), results: body.results };
};

describe("GET /api/search, semantic", () => {
  beforeEach(() => {
    process.env.MODAL_AI_EMBED_TEXT_URL = "https://embed.test";
    h.called = []; h.later = []; h.reports = [];
    h.rpc = {
      [PICTURES]: async () => ({ data: [photo("p1"), photo("p2"), photo("n1")], error: null }),
      [NOTES]: async () => ({ data: [photo("n1"), photo("n2", "e2")], error: null }),
    };
  });

  it("leads with the notes' photos, marked, each photo once", async () => {
    const r = await search();
    expect(r.ids).toEqual(["n1", "n2", "p1", "p2"]);
    expect(r.results.map((x: { fromNotes: boolean }) => x.fromNotes)).toEqual([true, true, false, false]);
  });

  it("never lets the notes push a picture match off the page", async () => {
    h.rpc[NOTES] = async () => ({ data: [photo("n1"), photo("n2"), photo("n3")], error: null });
    expect((await search("&limit=2")).ids).toEqual(["n1", "n2", "n3", "p1", "p2"]);
  });

  it("drops a photo from a gallery the caller does not own", async () => {
    h.rpc[NOTES] = async () => ({ data: [photo("theirs", "e9")], error: null });
    expect((await search()).ids).not.toContain("theirs");
  });

  it("leaves a search inside one gallery alone", async () => {
    await search("&eventId=e1");
    expect(h.called).toEqual([PICTURES]);
  });

  it("answers with the pictures when the notes fail, and reports it afterwards under its own name", async () => {
    h.rpc[NOTES] = async () => ({ data: null, error: { message: "boom" } });
    expect((await search()).ids).toEqual(["p1", "p2", "n1"]);
    expect(h.reports).toEqual([]);
    for (const fn of h.later) await fn();
    expect(h.reports).toEqual(["search.notes"]);
  });

  it("stops waiting for slow notes soon after the pictures are ready", async () => {
    h.rpc[NOTES] = (signal) =>
      new Promise((_, no) => signal!.addEventListener("abort", () => no(new Error("aborted"))));
    const started = Date.now();
    expect((await search()).ids).toEqual(["p1", "p2", "n1"]);
    expect(Date.now() - started).toBeLessThan(2500);
  }, 5000);

  it("still fails when the picture search fails, and reports it once", async () => {
    h.rpc[PICTURES] = async () => ({ data: null, error: { message: "down" } });
    h.rpc[NOTES] = (signal) =>
      new Promise((_, no) => signal!.addEventListener("abort", () => no(new Error("aborted"))));
    expect((await search()).status).toBe(500);
    for (const fn of h.later) await fn();
    expect(h.reports).toEqual(["search"]);
  });
});
