import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeBooksDb } from "@/lib/books-integration/fake-db";

const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: vi.fn(() => state.db) }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/analytics/log", () => ({ logActivity: vi.fn(async () => {}) }));
vi.mock("@/lib/faces/selfie-availability", () => ({ selfieSearchAvailable: vi.fn(async () => true) }));

import { POST } from "./route";
import { reportSystemError } from "@/lib/monitoring/report";
import { logActivity } from "@/lib/analytics/log";

const KEY = "books-route-key-0123456789abcdef";
const OWNER = "00000000-0000-4000-8000-00000000000a";
const STRANGER = "00000000-0000-4000-8000-00000000000b";
const EVT = "00000000-0000-4000-8000-0000000000e1";
const SPS_EVT = "11111111-1111-4111-8111-111111111111";
const GUEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const sps = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const img = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

let db: FakeBooksDb;
const body = (over: Record<string, unknown> = {}) => ({
  spsEventId: SPS_EVT,
  spsImageIds: [sps(1), sps(2)],
  guestKey: GUEST,
  label: "Amanda",
  ...over,
});
const req = (payload: unknown, key: string | null = KEY) =>
  new Request("https://app.test/api/integrations/books/guest-share", {
    method: "POST",
    headers: { ...(key ? { "X-Books-Key": key } : {}), "Content-Type": "application/json" },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });

const savedUrl = process.env.NEXT_PUBLIC_APP_URL;
let info: ReturnType<typeof vi.spyOn>;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  process.env.BOOKS_INTEGRATION_KEY = KEY;
  delete process.env.NEXT_PUBLIC_APP_URL;
  db = new FakeBooksDb();
  state.db = db;
  db.tables.events.push(
    { id: "web", slug: "tdp-website", user_id: OWNER, name: "TDP Website", settings: {}, created_at: "2026-01-01T00:00:00Z" },
    {
      id: EVT,
      slug: "acme-2026",
      user_id: OWNER,
      name: "Acme Summit",
      event_date: "2026-11-20",
      settings: { spsEventId: SPS_EVT, sharing: { password: "hunter2-gallery" } },
      created_at: "2026-11-21T00:00:00Z",
    }
  );
  for (const n of [1, 2, 3]) db.tables.images.push({ id: img(n), event_id: EVT, sps_image_id: sps(n) });
  vi.mocked(reportSystemError).mockClear();
  vi.mocked(logActivity).mockClear();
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

describe("POST /api/integrations/books/guest-share: the gate", () => {
  it("is 503 when the server has no key, before anything is read", async () => {
    delete process.env.BOOKS_INTEGRATION_KEY;
    const res = await POST(req(body()));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/BOOKS_INTEGRATION_KEY/);
    expect(db.log).toEqual([]);
  });

  it("is 401 for a missing or wrong key, before anything is read", async () => {
    expect((await POST(req(body(), null))).status).toBe(401);
    expect((await POST(req(body(), KEY + "x"))).status).toBe(401);
    const scout = new Request("https://app.test/x", { method: "POST", headers: { "X-Scout-Key": KEY }, body: "{}" });
    expect((await POST(scout)).status).toBe(401);
    expect(db.log).toEqual([]);
  });

  it("is 400 for a body that is not the documented shape", async () => {
    for (const b of ["not json", {}, body({ spsEventId: "nope" }), body({ guestKey: "a@b.co" }), body({ spsImageIds: ["x"] })]) {
      const res = await POST(req(b));
      expect(res.status, JSON.stringify(b)).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(db.log).toEqual([]);
  });
});

describe("POST /api/integrations/books/guest-share: answers", () => {
  it("returns the guest's link, private and uncached, with no secret in it", async () => {
    const res = await POST(req(body()));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const json = await res.json();
    expect(json).toEqual({
      status: "ok",
      event: { id: EVT, name: "Acme Summit", eventDate: "2026-11-20" },
      share: {
        url: expect.stringMatching(/^https:\/\/app\.pixeltrunk\.com\/gallery\/[A-Za-z0-9_-]{16}$/),
        imageCount: 2,
        passwordProtected: true,
        expiresAt: null,
      },
      gallery: null,
      unmatchedCount: 0,
    });
    const row = db.tables.shares[0];
    expect(row).toMatchObject({ event_id: EVT, share_type: "selection", image_ids: [img(1), img(2)] });
    const wire = JSON.stringify(json);
    for (const secret of ["hunter2-gallery", row.password_hash, GUEST, KEY]) expect(wire).not.toContain(secret);
  });

  it("logs ids and counts only", async () => {
    const res = await POST(req(body()));
    const { share } = await res.json();
    const slug = share.url.split("/").pop();
    const lines = [...info.mock.calls, ...errorLog.mock.calls].flat().join("\n");
    expect(lines).toMatch(/status=ok/);
    expect(lines).toMatch(/matched=2 unmatched=0/);
    for (const secret of [slug, GUEST, "Amanda", "hunter2-gallery", KEY]) expect(lines).not.toContain(secret);
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: OWNER,
        action: "share_created",
        eventId: EVT,
        shareId: db.tables.shares[0].id,
        metadata: { via: "books", imageCount: 2, label: "Amanda" },
      })
    );
  });

  it("is idempotent: the second call returns the same link and logs no new share", async () => {
    const first = await (await POST(req(body()))).json();
    const second = await (await POST(req(body()))).json();
    expect(second.share.url).toBe(first.share.url);
    expect(db.tables.shares).toHaveLength(1);
    expect(logActivity).toHaveBeenCalledTimes(1);
  });

  it("updates the share when the photo set changed", async () => {
    const first = await (await POST(req(body()))).json();
    const second = await (await POST(req(body({ spsImageIds: [sps(3)] })))).json();
    expect(second.share).toMatchObject({ url: first.share.url, imageCount: 1 });
    expect(db.tables.shares[0].image_ids).toEqual([img(3)]);
  });

  it("answers event_not_on_pixeltrunk for another owner's event", async () => {
    db.tables.events.find((e) => e.id === EVT)!.user_id = STRANGER;
    const res = await POST(req(body()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "event_not_on_pixeltrunk" });
    expect(db.tables.shares).toEqual([]);
  });

  it("answers no_photos_matched when nothing maps", async () => {
    const res = await POST(req(body({ spsImageIds: [sps(9)] })));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "no_photos_matched", share: null, unmatchedCount: 1 });
    expect(db.tables.shares).toEqual([]);
    expect(logActivity).not.toHaveBeenCalled();
  });

  it("is a reported 500 on a read error, never 'no photos'", async () => {
    db.failNext = { op: "select", table: "images", error: { message: "upstream request timeout" } };
    const res = await POST(req(body()));
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json).toEqual({ error: "Books integration request failed." });
    expect(json.status).toBeUndefined();
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(reportSystemError).toHaveBeenCalledWith("books.guest-share", expect.anything(), expect.objectContaining({ spsEventId: SPS_EVT }));
    expect(db.tables.shares).toEqual([]);
  });

  it("is a 503 when there is no studio account", async () => {
    db.tables.events = db.tables.events.filter((e) => e.slug !== "tdp-website");
    expect((await POST(req(body()))).status).toBe(503);
  });

  it("never puts localhost in a production answer", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3002";
    vi.stubEnv("NODE_ENV", "production");
    try {
      const json = await (await POST(req(body()))).json();
      expect(json.share.url).toMatch(/^https:\/\/app\.pixeltrunk\.com\/gallery\//);
      expect(JSON.stringify(json)).not.toMatch(/localhost/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
