import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/** The archive's semantic search: the pictures, plus what the gallery notes add. */
const h = vi.hoisted(() => ({
  rpc: {} as Record<string, (signal?: AbortSignal) => Promise<{ data: unknown; error: unknown }>>,
  called: [] as string[],
  later: [] as (() => unknown)[],
  reports: [] as string[],
  embed: (async () => [[0.1]]) as (texts: string[], who: unknown, ms?: number) => Promise<number[][]>,
  embedded: 0,
  noteRows: [] as { event_id: string }[] | Error | "hang",
  /** What the note check asked the database for. */
  asked: [] as unknown[][],
  rpcArgs: {} as Record<string, Record<string, unknown>>,
  locked: new Set<string>(),
}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => unknown) => void h.later.push(fn),
}));
vi.mock("@/lib/monitoring/report", () => ({
  reportSystemError: async (context: string) => void h.reports.push(context),
}));
vi.mock("@/lib/ai-index/embed-text", () => ({ embedTexts: (t: string[], who: unknown, ms?: number) => { h.embedded++; return h.embed(t, who, ms); } }));
vi.mock("@/lib/supabase/paged", () => ({ readAllRows: async () => [{ id: "e1" }, { id: "e2" }] }));
vi.mock("@/lib/sections/gallery-members", () => ({ coverUploadIdsAmong: async () => new Set() }));
vi.mock("@/lib/r2/client", () => ({ getThumbnailKey: (k: string) => k, getPresignedDownloadUrl: async (k: string) => k }));
vi.mock("@/lib/picks/resolve", () => ({ eventFacts: async (_s: unknown, _u: unknown, ids: string[]) =>
    new Map(ids.map((id) => [id, { name: `Gallery ${id}`, locked: h.locked.has(id) }])) }));
vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () => ({
    user: { id: "u1" },
    supabase: {
      from: (table: string) => {
        let signal: AbortSignal | undefined;
        const note = (...a: unknown[]) => (table === "gallery_notes" && h.asked.push(a), q);
        const q = {
          select: (c: string) => note("select", c),
          eq: (c: string, v: unknown) => note("eq", c, v),
          limit: (n: number) => note("limit", n),
          filter: (c: string, op: string, v: unknown) => note("filter", c, op, v),
          abortSignal: (a: AbortSignal) => ((signal = a), q),
          maybeSingle: async () => ({ data: { id: "e1" }, error: null }),
          then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) =>
            (h.noteRows === "hang"
              ? new Promise((_, stop) => signal?.addEventListener("abort", () => stop(new Error("aborted"))))
              : Promise.resolve(
                  h.noteRows instanceof Error ? { data: null, error: h.noteRows } : { data: h.noteRows, error: null }
                )
            ).then(ok, no),
        };
        return q;
      },
      rpc: (name: string, args: Record<string, unknown>) => {
        h.called.push(name);
        h.rpcArgs[name] = args;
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
const FILENAMES = "search_images_by_filename";
const search = async (extra = "", type = "semantic") => {
  const res = await GET(new NextRequest(`https://x.test/api/search?type=${type}&q=overhead+snow${extra}`));
  const body = await res.json();
  return { status: res.status, type: body.type, galleriesMatch: body.galleriesMatch, ids: (body.results ?? []).map((r: { id: string }) => r.id), results: body.results };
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

describe("GET /api/search, filenames and the galleries beside them", () => {
  beforeEach(() => {
    process.env.MODAL_AI_EMBED_TEXT_URL = "https://embed.test";
    h.called = []; h.later = []; h.reports = []; h.asked = []; h.rpcArgs = {}; h.locked = new Set();
    h.embedded = 0;
    h.embed = async () => [[0.1]];
    h.noteRows = [{ event_id: "e2" }];
    h.rpc = {
      [FILENAMES]: async () => ({ data: [photo("f1"), photo("f2")], error: null }),
      [PICTURES]: async () => ({ data: [photo("p1")], error: null }),
      [NOTES]: async () => ({ data: [photo("n1", "e2"), photo("theirs", "e9")], error: null }),
    };
  });

  it("answers with every filename at once, says galleries match, and leaves the model alone", async () => {
    const r = await search("", "auto");
    expect(r).toMatchObject({ type: "filename", ids: ["f1", "f2"], galleriesMatch: true });
    expect(h.embedded).toBe(0);
    expect(h.called).toEqual([FILENAMES]);
  });

  it("checks only the caller's notes, for every word, whole", async () => {
    await search("", "auto");
    expect(h.asked).toEqual([
      // !inner is what makes the owner filter drop other accounts' notes.
      ["select", "event_id, events!inner(user_id)"],
      ["eq", "events.user_id", "u1"],
      ["limit", 41],
      ["filter", "words", "match", " (overhead)s? "],
      ["filter", "words", "match", " (snow)s? "],
    ]);
  });

  it.each([
    ["no note holds the words", 0, false],
    ["40 notes do", 40, true],
    ["too many do for the word to mean one", 41, false],
  ])("when %s", async (_, n, expected) => {
    h.noteRows = Array.from({ length: n }, () => ({ event_id: "e2" }));
    expect((await search("", "auto")).galleriesMatch).toBe(expected);
  });

  it("does not check inside one gallery, or when only filenames were asked for", async () => {
    expect((await search("&eventId=e1", "auto")).galleriesMatch).toBe(false);
    expect((await search("", "filename")).galleriesMatch).toBe(false);
    expect(h.asked).toEqual([]);
  });

  it.each([["fails", new Error("down")], ["hangs", "hang" as const]])(
    "still answers with the filenames when the check %s, and reports it once, afterwards",
    async (_, rows) => {
      h.noteRows = rows;
      const started = Date.now();
      expect(await search("", "auto")).toMatchObject({ status: 200, ids: ["f1", "f2"], galleriesMatch: false });
      expect(Date.now() - started).toBeLessThan(2500);
      expect(h.reports).toEqual([]);
      for (const fn of h.later) await fn();
      expect(h.reports).toEqual(["search.notes"]);
    },
    5000
  );

  it("goes by the pictures when no filename matches, and does not report the check twice", async () => {
    h.rpc[FILENAMES] = async () => ({ data: [], error: null });
    h.noteRows = new Error("down");
    expect(await search("", "auto")).toMatchObject({ type: "semantic", ids: ["n1", "p1"] });
    expect(h.later).toEqual([]);
  });

  it("type=notes: the caller's photos only, marked, locks kept", async () => {
    h.locked = new Set(["e2"]);
    const r = await search("", "notes");
    expect(r).toMatchObject({ status: 200, type: "notes", ids: ["n1"] });
    expect(r.results[0]).toMatchObject({ fromNotes: true, locked: true, eventName: "Gallery e2" });
    expect(h.called).toEqual([NOTES]);
    expect(h.rpcArgs[NOTES]).toMatchObject({
      target_user_id: "u1", word_patterns: [" (overhead)s? ", " (snow)s? "], max_matches: 40,
    });
  });

  it.each([
    ["the model", () => { h.embed = async () => { throw new Error("cold"); }; }],
    ["the database", () => { h.rpc[NOTES] = async () => ({ data: null, error: { message: "x" } }); }],
  ])("type=notes says it failed when %s does, so the page can offer a retry", async (_, breakIt) => {
    breakIt();
    expect((await search("", "notes")).status).toBe(503);
    expect(h.reports).toEqual([]);
    for (const fn of h.later) await fn();
    expect(h.reports).toEqual(["search.notes"]);
  });
});
