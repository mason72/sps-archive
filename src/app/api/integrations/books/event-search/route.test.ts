import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeBooksDb } from "@/lib/books-integration/fake-db";

const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: vi.fn(() => state.db) }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/faces/selfie-availability", () => ({ selfieSearchAvailable: vi.fn(async () => true) }));

import { POST } from "./route";
import { reportSystemError } from "@/lib/monitoring/report";
import { selfieSearchAvailable } from "@/lib/faces/selfie-availability";

const KEY = "books-route-key-0123456789abcdef";
const OWNER = "00000000-0000-4000-8000-00000000000a";
const STRANGER = "00000000-0000-4000-8000-00000000000b";
const HILTON_25 = "00000000-0000-4000-8000-0000000000e1";
const HILTON_24 = "00000000-0000-4000-8000-0000000000e2";
const WORKDAY = "00000000-0000-4000-8000-0000000000e3";
const QUERY = "the Hilton leadership conference";

let db: FakeBooksDb;
const req = (payload: unknown, key: string | null = KEY) =>
  new Request("https://app.test/api/integrations/books/event-search", {
    method: "POST",
    headers: { ...(key ? { "X-Books-Key": key } : {}), "Content-Type": "application/json" },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });

const savedUrl = process.env.NEXT_PUBLIC_APP_URL;
let info: ReturnType<typeof vi.spyOn>;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  process.env.BOOKS_INTEGRATION_KEY = KEY;
  delete process.env.BOOKS_GUEST_SLUG_SECRET;
  delete process.env.NEXT_PUBLIC_APP_URL;
  db = new FakeBooksDb();
  state.db = db;
  const event = (id: string, name: string, event_date: string | null, over: Record<string, unknown> = {}) => ({
    id,
    slug: `slug-${id.slice(-2)}`,
    user_id: OWNER,
    name,
    event_date,
    settings: {},
    created_at: "2026-01-01T00:00:00Z",
    ...over,
  });
  db.tables.events.push(
    event("web", "TDP Website", null, { slug: "tdp-website" }),
    event(HILTON_25, "Hilton 2025 All Suites & Focused Service Leadership Conference", "2025-03-10", {
      settings: { sharing: { password: "hunter2-gallery" } },
    }),
    event(HILTON_24, "Hilton 2024 Americas Leadership & Commercial Conference", "2024-03-12"),
    event(WORKDAY, "Workday // Aug 2025 Headshots", "2025-08-14")
  );
  db.tables.shares.push({
    id: "share-1",
    event_id: HILTON_25,
    slug: "hilton25main",
    share_type: "full",
    image_ids: null,
    password_hash: "pbkdf2:310000:aabbcc:ddeeff",
    expires_at: null,
    is_active: true,
    created_at: "2026-06-01T00:00:00Z",
  });
  vi.mocked(reportSystemError).mockClear();
  vi.mocked(selfieSearchAvailable).mockClear();
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.BOOKS_INTEGRATION_KEY;
  if (savedUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
  else process.env.NEXT_PUBLIC_APP_URL = savedUrl;
  info.mockRestore();
  errorLog.mockRestore();
});

describe("POST /api/integrations/books/event-search: the gate", () => {
  it("is 503 when the server has no key, before anything is read", async () => {
    delete process.env.BOOKS_INTEGRATION_KEY;
    const res = await POST(req({ query: QUERY }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/BOOKS_INTEGRATION_KEY/);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(db.log).toEqual([]);
  });

  it("is 401 for a missing or wrong key, before anything is read", async () => {
    const missing = await POST(req({ query: QUERY }, null));
    expect(missing.status).toBe(401);
    expect(missing.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await POST(req({ query: QUERY }, KEY + "x"))).status).toBe(401);
    const scout = new Request("https://app.test/x", { method: "POST", headers: { "X-Scout-Key": KEY }, body: "{}" });
    expect((await POST(scout)).status).toBe(401);
    // The key comes before the body: a bad body with no key is still a 401.
    expect((await POST(req("not json", null))).status).toBe(401);
    expect(db.log).toEqual([]);
  });

  it("needs no guest slug secret", async () => {
    expect(process.env.BOOKS_GUEST_SLUG_SECRET).toBeUndefined();
    expect((await POST(req({ query: QUERY }))).status).toBe(200);
  });

  it("is 400 invalid_body for a body that is not the documented shape", async () => {
    const bad = [
      "not json",
      {},
      [],
      { query: 7 },
      { query: " h " },
      { query: "x".repeat(201) },
      { query: QUERY, date: "March 10" },
      { query: QUERY, date: "2025-02-30" },
      { query: QUERY, date: null },
    ];
    for (const b of bad) {
      const res = await POST(req(b));
      expect(res.status, JSON.stringify(b)).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const json = await res.json();
      expect(json.code, JSON.stringify(b)).toBe("invalid_body");
      expect(typeof json.error).toBe("string");
    }
    expect(db.log).toEqual([]);
  });

  it("is 400 too_broad when only filler words are left, before anything is read", async () => {
    for (const query of ["photos", "my pictures from the event", "the gallery"]) {
      const res = await POST(req({ query }));
      expect(res.status, query).toBe(400);
      expect(await res.json()).toMatchObject({ code: "too_broad", error: expect.any(String) });
    }
    expect(db.log).toEqual([]);
    // "headshots" alone is broad but allowed.
    expect((await POST(req({ query: "headshots" }))).status).toBe(200);
  });
});

describe("POST /api/integrations/books/event-search: answers", () => {
  it("returns the matching events, newest first, private and uncached, with no secret", async () => {
    const res = await POST(req({ query: QUERY }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const json = await res.json();
    expect(json).toEqual({
      matches: [
        {
          id: HILTON_25,
          name: "Hilton 2025 All Suites & Focused Service Leadership Conference",
          eventDate: "2025-03-10",
          gallery: {
            url: "https://app.pixeltrunk.com/gallery/hilton25main",
            passwordProtected: true,
            selfieSearch: true,
          },
        },
        {
          id: HILTON_24,
          name: "Hilton 2024 Americas Leadership & Commercial Conference",
          eventDate: "2024-03-12",
          gallery: null,
        },
      ],
      total: 2,
      loose: false,
    });
    const wire = JSON.stringify(json);
    for (const secret of ["hunter2-gallery", "pbkdf2", "aabbcc", KEY]) expect(wire).not.toContain(secret);
    // Nothing is written anywhere.
    expect(db.log.every(([op]) => op === "select")).toBe(true);
    // The real availability check is what the route passes in, once per gallery.
    expect(selfieSearchAvailable).toHaveBeenCalledTimes(1);
    expect(selfieSearchAvailable).toHaveBeenCalledWith(db, HILTON_25, expect.objectContaining({ password: "hunter2-gallery" }));
  });

  it("narrows by year, and by a date near the event", async () => {
    const one = await (await POST(req({ query: "Hilton leadership conference 2025" }))).json();
    expect(one.matches.map((m: { id: string }) => m.id)).toEqual([HILTON_25]);
    expect(one.total).toBe(1);
    const dated = await (await POST(req({ query: QUERY, date: "2024-03-15" }))).json();
    expect(dated.matches.map((m: { id: string }) => m.id)).toEqual([HILTON_24]);
    expect(dated.total).toBe(1);
    // No Hilton event near that date: the date is ignored.
    const far = await (await POST(req({ query: QUERY, date: "2025-08-14" }))).json();
    expect(far.total).toBe(2);
  });

  it("answers an empty list, not an error, when nothing matches", async () => {
    const res = await POST(req({ query: "salesforce dreamforce" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ matches: [], total: 0, loose: false });
  });

  it("never returns another account's event or the website gallery", async () => {
    db.tables.events.find((e) => e.id === HILTON_25)!.user_id = STRANGER;
    db.tables.events.find((e) => e.slug === "tdp-website")!.name = "Hilton Leadership Conference Website";
    const json = await (await POST(req({ query: QUERY }))).json();
    expect(json.matches.map((m: { id: string }) => m.id)).toEqual([HILTON_24]);
    expect(json.total).toBe(1);
    expect(JSON.stringify(json)).not.toContain("hilton25main");
  });

  it("logs counts only: no query, no name, no link", async () => {
    await POST(req({ query: "Hilton leadership conference", date: "2025-03-10" }));
    const lines = [...info.mock.calls, ...errorLog.mock.calls].flat().join("\n");
    expect(lines).toBe("[books.event-search] total=1 returned=1 galleries=1 loose=false");
    for (const secret of ["ilton", "eadership", "hilton25main", "gallery/", "http", "2025-03-10", KEY]) {
      expect(lines).not.toContain(secret);
    }
  });

  it("is a reported 500 on a read error, never an empty list, and the report holds no query", async () => {
    db.failNext = { op: "select", table: "shares", error: { message: "upstream request timeout" } };
    const res = await POST(req({ query: QUERY }));
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json).toEqual({ error: "Books integration request failed." });
    expect(json.matches).toBeUndefined();
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(reportSystemError).toHaveBeenCalledTimes(1);
    const [context, , detail] = vi.mocked(reportSystemError).mock.calls[0];
    expect(context).toBe("books.event-search");
    expect(detail).toEqual({ words: 3, hasDate: false });
    const logged = [...info.mock.calls, ...errorLog.mock.calls].flat().join("\n");
    expect(logged).toBe("[books.event-search] failed");
  });

  it("is a reported 503 when there is no studio account", async () => {
    db.tables.events = db.tables.events.filter((e) => e.slug !== "tdp-website");
    const res = await POST(req({ query: QUERY }));
    expect(res.status).toBe(503);
    expect((await res.json()).matches).toBeUndefined();
    expect(reportSystemError).toHaveBeenCalledWith("books.event-search", expect.anything(), { words: 3, hasDate: false });
  });

  it("answers a production build from the production host only: any other address is a reported 503, never a link", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      for (const bad of ["http://localhost:3002", "https://pixeltrunk-git-branch.vercel.app", "https://staging.pixeltrunk.com"]) {
        process.env.NEXT_PUBLIC_APP_URL = bad;
        const res = await POST(req({ query: QUERY }));
        expect(res.status, bad).toBe(503);
        const json = await res.json();
        expect(json.matches).toBeUndefined();
        expect(JSON.stringify(json)).not.toMatch(/localhost|vercel\.app|staging/);
      }
      expect(reportSystemError).toHaveBeenCalledTimes(3);

      process.env.NEXT_PUBLIC_APP_URL = "https://app.pixeltrunk.com";
      const ok = await (await POST(req({ query: QUERY }))).json();
      expect(ok.matches[0].gallery.url).toBe("https://app.pixeltrunk.com/gallery/hilton25main");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
