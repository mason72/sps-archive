import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeBooksDb } from "@/lib/books-integration/fake-db";
import { guestShareSlug } from "@/lib/books-integration/guest-share";

const state = vi.hoisted(() => ({ db: null as unknown, deferred: [] as (() => unknown)[] }));

// after() needs a request scope vitest cannot provide: held, as in guest-share's tests.
vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, after: (fn: () => unknown) => void state.deferred.push(fn) };
});

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: vi.fn(() => state.db) }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/analytics/log", () => ({ logActivity: vi.fn(async () => {}) }));
vi.mock("@/lib/faces/selfie-availability", () => ({ selfieSearchAvailable: vi.fn(async () => false) }));

import { POST } from "./route";
import { POST as guestSharePOST } from "../guest-share/route";
import { reportSystemError } from "@/lib/monitoring/report";
import { logActivity } from "@/lib/analytics/log";

const KEY = "books-route-key-0123456789abcdef";
const SLUG_SECRET = "books-slug-secret-fedcba9876543210";
const OWNER = "00000000-0000-4000-8000-00000000000a";
const STRANGER = "00000000-0000-4000-8000-00000000000b";
const EVT26 = "00000000-0000-4000-8000-0000000000e1";
const EVT25 = "00000000-0000-4000-8000-0000000000e2";
const EVT_OTHER = "00000000-0000-4000-8000-0000000000e3";
const SPS26 = "11111111-1111-4111-8111-111111111126";
const SPS25 = "11111111-1111-4111-8111-111111111125";
const GUEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
let imgSeq = 0;
const img = () => `33333333-3333-4333-8333-${String(++imgSeq).padStart(12, "0")}`;

let db: FakeBooksDb;
const req = (payload: unknown, key: string | null = KEY) =>
  new Request("https://app.test/api/integrations/books/guest-find", {
    method: "POST",
    headers: { ...(key ? { "X-Books-Key": key } : {}), "Content-Type": "application/json" },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
const byId = (over: Record<string, unknown> = {}) => ({
  name: "Mandi Goyn",
  spsEventId: SPS26,
  guestKey: GUEST,
  label: "Mandi",
  ...over,
});
const byQuery = (over: Record<string, unknown> = {}) => ({
  name: "Mandi Goyn",
  query: "Appfolio",
  guestKey: GUEST,
  ...over,
});
const call = async (payload: unknown) => {
  const res = await POST(req(payload));
  return { res, json: await res.json() };
};

function addPhoto(eventId: string, filename: string, over: Record<string, unknown> = {}) {
  const id = img();
  db.tables.images.push({
    id,
    event_id: eventId,
    original_filename: filename,
    thumbnail_generated: true,
    is_cover_upload: false,
    ...over,
  });
  return id;
}

let info: ReturnType<typeof vi.spyOn>;
let errorLog: ReturnType<typeof vi.spyOn>;
let mandi26: string[];

beforeEach(() => {
  process.env.BOOKS_INTEGRATION_KEY = KEY;
  process.env.BOOKS_GUEST_SLUG_SECRET = SLUG_SECRET;
  delete process.env.NEXT_PUBLIC_APP_URL;
  state.deferred.length = 0;
  imgSeq = 0;
  db = new FakeBooksDb();
  state.db = db;
  db.tables.events.push(
    { id: "web", slug: "tdp-website", user_id: OWNER, name: "TDP Website", settings: {}, created_at: "2026-01-01T00:00:00Z" },
    {
      id: EVT26,
      slug: "appfolio-aug26",
      user_id: OWNER,
      name: "Appfolio Summit 2026",
      event_date: "2026-08-05",
      settings: { spsEventId: SPS26, sharing: { password: "hunter2-gallery" } },
      created_at: "2026-08-06T00:00:00Z",
    },
    {
      id: EVT25,
      slug: "appfolio-aug25",
      user_id: OWNER,
      name: "Appfolio Summit 2025",
      event_date: "2025-08-06",
      settings: { spsEventId: SPS25 },
      created_at: "2025-08-07T00:00:00Z",
    },
    // Another account's event with the same name and SPS id: never a candidate.
    {
      id: EVT_OTHER,
      slug: "appfolio-copy",
      user_id: STRANGER,
      name: "Appfolio Summit 2026",
      event_date: "2026-08-05",
      settings: { spsEventId: SPS26 },
      created_at: "2026-08-06T00:00:00Z",
    }
  );
  mandi26 = [
    addPhoto(EVT26, "Mandi Goyn_26-08-05_Appfolio_322.jpg"),
    addPhoto(EVT26, "Mandi Goyn_26-08-05_Appfolio_1000.jpg"),
    addPhoto(EVT26, "Mandi Goyn_26-08-05_Appfolio_323.jpg", { thumbnail_generated: false }),
  ];
  addPhoto(EVT26, "Mandi Goynes_26-08-05_Appfolio_400.jpg");
  addPhoto(EVT26, "Mandi_26-08-05_Appfolio_401.jpg");
  addPhoto(EVT26, "Amanda Smith_26-08-05_Appfolio_402.jpg");
  addPhoto(EVT26, "Mandi Goyn_logo.png", { is_cover_upload: true });
  addPhoto(EVT25, "Pat Lee_25-08-06_Appfolio_1.jpg");
  addPhoto(EVT_OTHER, "Mandi Goyn_26-08-05_Appfolio_9.jpg");
  vi.mocked(reportSystemError).mockClear();
  vi.mocked(logActivity).mockClear();
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.BOOKS_INTEGRATION_KEY;
  delete process.env.BOOKS_GUEST_SLUG_SECRET;
  info.mockRestore();
  errorLog.mockRestore();
});

describe("POST /api/integrations/books/guest-find: the gate", () => {
  it("is 503 without a key, 401 with a wrong one, 503 not_configured without a slug secret, before any read", async () => {
    delete process.env.BOOKS_INTEGRATION_KEY;
    expect((await POST(req(byId()))).status).toBe(503);
    process.env.BOOKS_INTEGRATION_KEY = KEY;
    expect((await POST(req(byId(), null))).status).toBe(401);
    expect((await POST(req(byId(), KEY + "x"))).status).toBe(401);
    process.env.BOOKS_GUEST_SLUG_SECRET = "too-short";
    const res = await POST(req(byId()));
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("not_configured");
    expect(db.log).toEqual([]);
  });

  it("is 400 bad_request for a body that is not the documented shape, before any read", async () => {
    for (const b of ["not json", {}, byId({ query: "Appfolio" }), { name: "Mandi Goyn", guestKey: GUEST }, byId({ name: "M" }), byId({ guestKey: "m@x.co" })]) {
      const res = await POST(req(b));
      expect(res.status, JSON.stringify(b)).toBe(400);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect((await res.json()).code, JSON.stringify(b)).toBe("bad_request");
    }
    expect(db.log).toEqual([]);
  });
});

describe("POST /api/integrations/books/guest-find: finding the guest", () => {
  it("shares exactly the photos named for the guest, in booth order, and lists every candidate", async () => {
    const { res, json } = await call(byId());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(json).toEqual({
      status: "ok",
      events: [
        { id: EVT26, name: "Appfolio Summit 2026", eventDate: "2026-08-05", spsEventId: SPS26, photoCount: 3, gallery: null },
      ],
      share: {
        url: expect.stringMatching(/^https:\/\/app\.pixeltrunk\.com\/gallery\/bk-[A-Za-z0-9_-]{16}$/),
        imageCount: 2, // the one still processing is shared but not yet shown
        passwordProtected: true,
        expiresAt: null,
      },
    });
    expect(db.tables.shares).toHaveLength(1);
    // "Mandi", "Mandi Goynes", the cover upload and the other account's photo are not in it.
    expect(db.tables.shares[0]).toMatchObject({
      event_id: EVT26,
      share_type: "selection",
      image_ids: [mandi26[0], mandi26[2], mandi26[1]], // _322, _323, _1000
      download_pin: null,
    });
    const wire = JSON.stringify(json);
    for (const secret of ["hunter2-gallery", db.tables.shares[0].password_hash, GUEST, KEY, SLUG_SECRET]) {
      expect(wire).not.toContain(secret);
    }
  });

  it("is the same link guest-share makes for the same guest: one share per (event, guestKey)", async () => {
    const { json } = await call(byId());
    const slug = guestShareSlug(SLUG_SECRET, EVT26, GUEST);
    expect(json.share.url).toBe(`https://app.pixeltrunk.com/gallery/${slug}`);
  });

  it("is idempotent: a second call returns the same link, writes nothing and logs one share", async () => {
    const first = (await call(byId())).json;
    const writes = db.writes("shares").length;
    const second = (await call(byId())).json;
    expect(second.share.url).toBe(first.share.url);
    expect(db.tables.shares).toHaveLength(1);
    expect(db.writes("shares").length).toBe(writes);
    for (const fn of state.deferred.splice(0)) await fn();
    expect(logActivity).toHaveBeenCalledTimes(1);
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: OWNER,
        action: "share_created",
        eventId: EVT26,
        metadata: { via: "books", imageCount: 3, label: "Mandi" },
      })
    );
  });

  it("matches the exact words only: 'Mandi' and 'Mandi Goynes' are other guests", async () => {
    const mandi = (await call(byId({ name: "Mandi", guestKey: GUEST.replace("9f", "aa") }))).json;
    expect(mandi.status).toBe("ok");
    expect(mandi.events[0].photoCount).toBe(1);
    expect(db.tables.shares.at(-1)!.image_ids).toHaveLength(1);
    expect(db.tables.shares.at(-1)!.image_ids).not.toContain(mandi26[0]);

    const goynes = (await call(byId({ name: "Mandi Goynes", guestKey: GUEST.replace("9f", "bb") }))).json;
    expect(goynes.status).toBe("ok");
    expect(goynes.events[0].photoCount).toBe(1);
    expect(db.tables.shares.at(-1)!.image_ids).not.toContain(mandi26[0]);

    const nobody = (await call(byId({ name: "Mandi Goyn Smith" }))).json;
    expect(nobody).toMatchObject({ status: "none", share: null });
  });

  it("folds accents and case, both ways, in every encoding", async () => {
    const nfc = addPhoto(EVT26, "José Núñez_26-08-05_Appfolio_500.jpg");
    const nfd = addPhoto(EVT26, "José Núñez_26-08-05_Appfolio_501.jpg");
    const plain = addPhoto(EVT26, "JOSE NUNEZ_26-08-05_Appfolio_502.jpg");
    for (const name of ["jose nunez", "José Núñez", "JOSÉ NÚÑEZ"]) {
      const { json } = await call(byId({ name, guestKey: GUEST }));
      expect(json.status, name).toBe("ok");
      expect(json.events[0].photoCount, name).toBe(3);
    }
    expect(db.tables.shares).toHaveLength(1);
    expect([...db.tables.shares[0].image_ids].sort()).toEqual([nfc, nfd, plain].sort());
  });

  it("answers none, with every candidate and its gallery, when no photo carries the name", async () => {
    db.tables.shares.push({
      id: "full-1", slug: "open-gallery", event_id: EVT26, share_type: "full", is_active: true,
      password_hash: null, expires_at: null, created_at: "2026-08-07T00:00:00Z",
    });
    const { res, json } = await call(byId({ name: "Pat Lee" }));
    expect(res.status).toBe(200);
    expect(json).toEqual({
      status: "none",
      events: [
        {
          id: EVT26, name: "Appfolio Summit 2026", eventDate: "2026-08-05", spsEventId: SPS26, photoCount: 0,
          gallery: { url: "https://app.pixeltrunk.com/gallery/open-gallery", passwordProtected: false, selfieSearch: false },
        },
      ],
      share: null,
    });
    expect(db.tables.shares).toHaveLength(1); // the full share only
  });

  it("answers none with no events when nothing is a candidate", async () => {
    const unknown = (await call(byId({ spsEventId: "11111111-1111-4111-8111-999999999999" }))).json;
    expect(unknown).toEqual({ status: "none", events: [], share: null });
    const noName = (await call(byQuery({ query: "Grafana" }))).json;
    expect(noName).toEqual({ status: "none", events: [], share: null });
    expect(db.log.some(([, t]) => t === "images")).toBe(false);
  });
});

describe("POST /api/integrations/books/guest-find: scope", () => {
  it("spsEventId reads only the studio's events pulled from that SPS event", async () => {
    addPhoto(EVT25, "Mandi Goyn_25-08-06_Appfolio_2.jpg");
    const { json } = await call(byId({ spsEventId: SPS25 }));
    expect(json.status).toBe("ok");
    expect(json.events.map((e: { id: string }) => e.id)).toEqual([EVT25]);
    expect(db.tables.shares[0].event_id).toBe(EVT25);
    // Another account's copy of SPS26 is never read, let alone shared.
    await call(byId({ guestKey: GUEST.replace("9f", "cc") }));
    expect(db.tables.shares.every((s) => s.event_id !== EVT_OTHER)).toBe(true);
  });

  it("query reads the events event-search would match, newest first, never another account's", async () => {
    const { json } = await call(byQuery());
    expect(json.status).toBe("ok");
    expect(json.events.map((e: { id: string; photoCount: number }) => [e.id, e.photoCount])).toEqual([
      [EVT26, 3],
      [EVT25, 0],
    ]);
    expect(db.tables.shares[0].event_id).toBe(EVT26);
  });

  it("a date narrows a query to the events near it", async () => {
    addPhoto(EVT25, "Mandi Goyn_25-08-06_Appfolio_2.jpg");
    const { json } = await call(byQuery({ date: "2025-08-05" }));
    expect(json.status).toBe("ok");
    expect(json.events.map((e: { id: string }) => e.id)).toEqual([EVT25]);
  });

  it("answers ambiguous, minting nothing, when the name is in more than one candidate", async () => {
    addPhoto(EVT25, "Mandi Goyn_25-08-06_Appfolio_2.jpg");
    const { res, json } = await call(byQuery());
    expect(res.status).toBe(200);
    expect(json.status).toBe("ambiguous");
    expect(json.share).toBeNull();
    expect(json.events.map((e: { id: string; photoCount: number }) => [e.id, e.photoCount])).toEqual([
      [EVT26, 3],
      [EVT25, 1],
    ]);
    expect(db.writes("shares")).toEqual([]);
  });

  it("is 400 too_broad above 12 candidate events, reading no photos", async () => {
    // The two Appfolio Summits plus eleven roadshows: thirteen candidates.
    for (let i = 0; i < 11; i++) {
      db.tables.events.push({
        id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
        slug: `appfolio-${i}`, user_id: OWNER, name: `Appfolio Roadshow ${i}`, event_date: "2024-01-01",
        settings: {}, created_at: "2024-01-02T00:00:00Z",
      });
    }
    const res = await POST(req(byQuery()));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String), code: "too_broad" });
    expect(db.log.some(([, t]) => t === "images")).toBe(false);
    expect(db.writes("shares")).toEqual([]);
    // Twelve is still answered.
    db.tables.events.pop();
    expect((await POST(req(byQuery()))).status).toBe(200);
    // A query with no significant word is too broad as well.
    const filler = await POST(req(byQuery({ query: "my photos" })));
    expect(filler.status).toBe(400);
    expect((await filler.json()).code).toBe("too_broad");
  });
});

describe("POST /api/integrations/books/guest-find: review fixes", () => {
  it("counts every event of an SPS id before refusing too_broad (no limit ahead of the filter)", async () => {
    for (let i = 0; i < 12; i++) {
      db.tables.events.push({
        id: `00000000-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`,
        slug: `copy-${i}`, user_id: OWNER, name: `Copy ${i}`, event_date: "2024-01-01",
        settings: { spsEventId: SPS26 }, created_at: "2024-01-02T00:00:00Z",
      });
    }
    const res = await POST(req(byId()));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("too_broad");
    db.tables.events.pop();
    expect((await POST(req(byId()))).status).toBe(200);
  });

  it("takes a null date as no date, with an event id or a query", async () => {
    expect((await POST(req(byId({ date: null })))).status).toBe(200);
    expect((await POST(req(byQuery({ date: null, guestKey: GUEST.replace("9f", "ee") })))).status).toBe(200);
  });

  it("reads the galleries before writing: a failed gallery read leaves no share behind", async () => {
    // The first shares read is the slug lookup; fail the second (the gallery read).
    let sharesReads = 0;
    const origFrom = db.from.bind(db);
    db.from = ((table: string) => {
      if (table === "shares") {
        sharesReads++;
        if (sharesReads === 2) db.failNext = { op: "select", table: "shares", error: { message: "timeout" } };
      }
      return origFrom(table);
    }) as typeof db.from;
    const res = await POST(req(byId()));
    expect(res.status).toBe(500);
    expect(db.tables.shares).toEqual([]);
  });
});

describe("POST /api/integrations/books/guest-find: refusals", () => {
  it("answers too_many_photos above 200 matches, minting nothing", async () => {
    for (let i = 0; i < 198; i++) addPhoto(EVT26, `Mandi Goyn_26-08-05_Appfolio_${2000 + i}.jpg`);
    const at201 = (await call(byId())).json;
    expect(at201).toMatchObject({ status: "too_many_photos", share: null });
    expect(at201.events[0].photoCount).toBe(201);
    expect(db.writes("shares")).toEqual([]);
    // Exactly 200 is shared.
    db.tables.images = db.tables.images.filter((r) => r.original_filename !== "Mandi Goyn_26-08-05_Appfolio_2197.jpg");
    const at200 = (await call(byId())).json;
    expect(at200.status).toBe("ok");
    expect(db.tables.shares[0].image_ids).toHaveLength(200);
  });

  it("is 409 link_disabled, as guest-share, for a share the owner switched off", async () => {
    await call(byId());
    db.tables.shares[0].is_active = false;
    const { res, json } = await call(byId());
    expect(res.status).toBe(409);
    expect(json).toEqual({ status: "link_disabled" });
    expect(db.tables.shares).toHaveLength(1);
  });

  it("answers sharing_expired, with no share and no gallery, once the event's expiry has passed", async () => {
    db.tables.events.find((e) => e.id === EVT26)!.settings.sharing.expiresAt = "2020-01-01T00:00:00.000Z";
    db.tables.shares.push({
      id: "full-1", slug: "open-gallery", event_id: EVT26, share_type: "full", is_active: true,
      password_hash: null, expires_at: null, created_at: "2026-08-07T00:00:00Z",
    });
    const { res, json } = await call(byId());
    expect(res.status).toBe(200);
    expect(json).toMatchObject({ status: "sharing_expired", share: null });
    expect(json.events[0]).toMatchObject({ id: EVT26, photoCount: 3, gallery: null });
    expect(db.writes("shares")).toEqual([]);
  });

  it("is a reported 500 on a read error, never 'none'", async () => {
    db.failNext = { op: "select", table: "images", error: { message: "upstream request timeout" } };
    const { res, json } = await call(byId());
    expect(res.status).toBe(500);
    expect(json).toEqual({ error: "Books integration request failed." });
    expect(reportSystemError).toHaveBeenCalledWith(
      "books.guest-find",
      expect.anything(),
      expect.objectContaining({ by: "spsEventId", spsEventId: SPS26 })
    );
  });
});

describe("POST /api/integrations/books/guest-find: what is logged", () => {
  it("ids and counts only: never the name, query, slug, guest key or label", async () => {
    const { json } = await call(byQuery({ label: "Mandi" }));
    await call(byId({ name: "José Núñez", guestKey: GUEST.replace("9f", "dd") }));
    db.failNext = { op: "select", table: "images", error: { message: "boom" } };
    await call(byId({ name: "Pat Lee" }));
    const slug = json.share.url.split("/").pop();
    const lines = [...info.mock.calls, ...errorLog.mock.calls].flat().join("\n");
    expect(lines).toMatch(/status=ok candidates=2 withPhotos=1/);
    const reported = JSON.stringify(vi.mocked(reportSystemError).mock.calls);
    for (const secret of [slug, GUEST, "Mandi", "Goyn", "José", "Pat Lee", "Appfolio", "hunter2-gallery"]) {
      expect(lines).not.toContain(secret);
      expect(reported).not.toContain(secret);
    }
  });
});

describe("guest-share after the shared minting refactor", () => {
  it("still mints, and guest-find reuses that guest's link", async () => {
    const sps = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
    for (const [i, id] of mandi26.entries()) {
      db.tables.images.find((r) => r.id === id)!.sps_image_id = sps(i + 1);
    }
    const shareRes = await guestSharePOST(
      new Request("https://app.test/api/integrations/books/guest-share", {
        method: "POST",
        headers: { "X-Books-Key": KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ spsEventId: SPS26, spsImageIds: [sps(1)], guestKey: GUEST }),
      })
    );
    const shared = await shareRes.json();
    expect(shared.status).toBe("ok");
    const found = (await call(byId())).json;
    expect(found.share.url).toBe(shared.share.url);
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0].image_ids).toHaveLength(3); // brought up to the name's full set
  });
});
