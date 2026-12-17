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
      sharedEventId: EVT26,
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
      sharedEventId: null,
    });
    expect(db.tables.shares).toHaveLength(1); // the full share only
  });

  it("answers none with no events when nothing is a candidate", async () => {
    const unknown = (await call(byId({ spsEventId: "11111111-1111-4111-8111-999999999999" }))).json;
    expect(unknown).toEqual({ status: "none", events: [], share: null, sharedEventId: null });
    const noName = (await call(byQuery({ query: "Grafana" }))).json;
    expect(noName).toEqual({ status: "none", events: [], share: null, sharedEventId: null });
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

describe("POST /api/integrations/books/guest-find: squashed names (2026-12-17)", () => {
  it("finds a guest whose booth wrote the name with no space, in either case", async () => {
    const squashed = addPhoto(EVT26, "MandiGoyn_26-08-05_Appfolio_500.jpg");
    const lower = addPhoto(EVT26, "mandigoyn_26-08-05_Appfolio_501.jpg");
    addPhoto(EVT26, "MandiGoynes_26-08-05_Appfolio_502.jpg");
    const { json } = await call(byId());
    expect(json.status).toBe("ok");
    expect(json.events[0].photoCount).toBe(5);
    expect(db.tables.shares[0].image_ids).toEqual(expect.arrayContaining([...mandi26, squashed, lower]));
    expect(db.tables.shares[0].image_ids).toHaveLength(5);
  });
});

describe("POST /api/integrations/books/guest-find: anywhere (2026-12-17)", () => {
  const AP26 = "00000000-0000-4000-8000-0000000000a1";
  const anywhere = (over: Record<string, unknown> = {}) => ({
    name: "Gwen Fretenborough",
    anywhere: true,
    query: "AP Conference in Las Vegas",
    date: "2026-07-23",
    guestKey: GUEST,
    ...over,
  });
  const addEvent = (id: string, name: string, eventDate: string | null, user = OWNER) =>
    db.tables.events.push({
      id, slug: `slug-${id.slice(-4)}`, user_id: user, name, event_date: eventDate,
      settings: {}, created_at: "2026-01-01T00:00:00Z",
    });
  let gwen: string[];
  beforeEach(() => {
    addEvent(AP26, "AP Annual Conference 2026", "2026-07-22");
    gwen = [1, 2, 3].map((n) => addPhoto(AP26, `GwenFretenborough_26-07-22_AP_${n}.jpg`));
    addPhoto(AP26, "Gwen Fret_26-07-22_AP_9.jpg");
  });

  it("finds Gwen: the event did not carry 'Las Vegas', her name had no space, and she is still found", async () => {
    // The scoped search misses her: no event is called all of those words.
    expect((await call(byQuery({ name: "Gwen Fretenborough", query: "AP Conference in Las Vegas" }))).json.status)
      .toBe("none");
    const { json } = await call(anywhere());
    expect(json.status).toBe("ok");
    expect(json.events).toEqual([expect.objectContaining({ id: AP26, photoCount: 3, agrees: true })]);
    expect(db.tables.shares[0].event_id).toBe(AP26);
    expect([...db.tables.shares[0].image_ids].sort()).toEqual([...gwen].sort());
    expect(json.share.url).toContain("/gallery/");
  });

  it("a distinctive word alone is a clue; a date alone is a clue", async () => {
    expect((await call(anywhere({ date: undefined, query: "AP" }))).json.status).toBe("ok");
    expect((await call(anywhere({ query: undefined, guestKey: GUEST.replace("9f", "aa") }))).json.status).toBe("ok");
  });

  it("answers unconfirmed, minting nothing, when the only event holding the name disagrees with every clue", async () => {
    const { json } = await call(anywhere({ query: "Google Cloud Next", date: "2026-04-01" }));
    expect(json.status).toBe("unconfirmed");
    expect(json.share).toBeNull();
    expect(json.events).toEqual([expect.objectContaining({ id: AP26, photoCount: 3, agrees: false })]);
    expect(db.writes("shares")).toEqual([]);
  });

  it("a word that names many events is no clue: 'conference' alone confirms nothing", async () => {
    for (let i = 0; i < 4; i++) addEvent(`00000000-0000-4000-8000-0000000002${i}0`, `Client ${i} Conference`, "2025-01-01");
    const { json } = await call(anywhere({ query: "the conference", date: undefined }));
    expect(json.status).toBe("unconfirmed");
    expect(db.writes("shares")).toEqual([]);
  });

  it("picks the event agreeing with the most clues when the name is at two; ambiguous on a tie", async () => {
    const AP25 = "00000000-0000-4000-8000-0000000000a2";
    addEvent(AP25, "College Board // AP Annual Conference", "2025-07-16");
    addPhoto(AP25, "Gwen Fretenborough_25-07-16_AP_1.jpg");
    const dated = await call(anywhere());
    expect(dated.json.status).toBe("ok");
    expect(dated.json.events.map((e: { id: string; agrees: boolean }) => [e.id, e.agrees])).toEqual([
      [AP26, true],
      [AP25, true], // "AP" agrees too, but the date's week is AP26's alone
    ]);
    expect(db.tables.shares[0].event_id).toBe(AP26);
    expect(dated.json.sharedEventId).toBe(AP26);
    // "AP" with no date agrees with both: a person decides.
    const both = await call(anywhere({ date: undefined, query: "AP", guestKey: GUEST.replace("9f", "bb") }));
    expect(both.json.status).toBe("ambiguous");
    expect(both.json.share).toBeNull();
  });

  it("never counts another account's event, the website gallery, or a cover upload", async () => {
    const THEIRS = "00000000-0000-4000-8000-0000000000a3";
    addEvent(THEIRS, "AP Annual Conference 2026", "2026-07-22", STRANGER);
    addPhoto(THEIRS, "Gwen Fretenborough_26-07-22_AP_1.jpg");
    addPhoto("web", "Gwen Fretenborough_site.jpg");
    addPhoto(AP26, "Gwen Fretenborough_logo.png", { is_cover_upload: true });
    const { json } = await call(anywhere());
    expect(json.status).toBe("ok");
    expect(json.events.map((e: { id: string }) => e.id)).toEqual([AP26]);
    expect(db.tables.shares[0].image_ids).toHaveLength(3);
  });

  it("refuses an anywhere search with no clue, a short or one-word name, or an event id", async () => {
    const code = async (payload: unknown) => {
      const res = await POST(req(payload));
      return [res.status, (await res.json()).code];
    };
    expect(await code(anywhere({ query: undefined, date: undefined }))).toEqual([400, "too_broad"]);
    expect(await code(anywhere({ query: "my photos", date: undefined }))).toEqual([400, "too_broad"]);
    expect(await code(anywhere({ name: "Gwen" }))).toEqual([400, "too_broad"]);
    expect(await code(anywhere({ name: "Li Wu" }))).toEqual([400, "too_broad"]);
    expect(await code(anywhere({ name: "김민수 Kim" }))).toEqual([400, "too_broad"]);
    expect(await code(anywhere({ spsEventId: SPS26 }))).toEqual([400, "bad_request"]);
    expect(await code(anywhere({ anywhere: "yes" }))).toEqual([400, "bad_request"]);
    expect(await code(anywhere({ date: "July 23" }))).toEqual([400, "bad_request"]);
    expect(db.log.some(([, t]) => t === "images")).toBe(false);
  });

  it("is too_broad when the name is on photos at more than 12 events that agree", async () => {
    for (let i = 0; i < 13; i++) {
      const id = `00000000-0000-4000-8000-0000000003${String(i).padStart(2, "0")}`;
      addEvent(id, `AP Workshop ${i}`, "2026-07-20");
      addPhoto(id, `Gwen Fretenborough_26-07-20_AP_${i}.jpg`);
    }
    const res = await POST(req(anywhere()));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("too_broad");
    expect(db.writes("shares")).toEqual([]);
  });

  it("never lets a weaker match stand in: a same-week stranger with the name is not her (review)", async () => {
    // Her event fits the date AND "AP", but her files carry another spelling.
    const EXPO = "00000000-0000-4000-8000-0000000000a4";
    addEvent(EXPO, "Globex Expo", "2026-07-21"); // fits the date only
    addPhoto(EXPO, "Sarah Kim_26-07-21_Globex_1.jpg");
    const { json } = await call(anywhere({ name: "Sarah Kim" }));
    expect(json.status).toBe("unconfirmed");
    expect(json.events).toEqual([expect.objectContaining({ id: EXPO, agrees: true })]);
    expect(db.writes("shares")).toEqual([]);
  });

  it("a clue that names more than 12 events is no clue: unconfirmed, nothing minted (review)", async () => {
    for (let i = 0; i < 12; i++) addEvent(`00000000-0000-4000-8000-0000000004${String(i).padStart(2, "0")}`, `Client ${i} Party`, "2026-07-24");
    // A date alone: 13 events in that week, and her name at one of them.
    const { json } = await call(anywhere({ query: undefined }));
    expect(json.status).toBe("unconfirmed");
    expect(db.writes("shares")).toEqual([]);
    // One event fewer in the week is narrow enough.
    db.tables.events = db.tables.events.filter((e) => e.id !== "00000000-0000-4000-8000-000000000411");
    expect((await call(anywhere({ query: undefined }))).json.status).toBe("ok");
  });

  it("stops reading at the cap and answers too_broad (review)", async () => {
    for (let i = 0; i < 5001; i++) addPhoto(EVT_OTHER, `Gwen Fretenborough_x_${i}.jpg`);
    const res = await POST(req(anywhere()));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("too_broad");
    // Six pages of 1,000 at most, never the whole match.
    expect(db.log.filter(([op, t]) => op === "select" && t === "images").length).toBeLessThanOrEqual(6);
  });

  it("query mode never takes the date's week: no event called all those words is none (review)", async () => {
    const { json } = await call(byQuery({ name: "Gwen Fretenborough", query: "AP Conference in Las Vegas", date: "2026-07-23" }));
    expect(json.status).toBe("none");
    expect(json.events).toEqual([]);
  });

  it("logs the shape only: by=anywhere, never the name or the clue", async () => {
    await call(anywhere());
    const lines = info.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    for (const secret of ["Gwen", "Fretenborough", "Vegas", GUEST]) expect(lines).not.toContain(secret);
  });
});

describe("POST /api/integrations/books/guest-find: eventId (a person approves a guess)", () => {
  it("reads only that one studio event", async () => {
    addPhoto(EVT25, "Mandi Goyn_25-08-06_Appfolio_2.jpg");
    const { json } = await call({ name: "Mandi Goyn", eventId: EVT25, guestKey: GUEST });
    expect(json.status).toBe("ok");
    expect(json.events.map((e: { id: string }) => e.id)).toEqual([EVT25]);
    expect(db.tables.shares[0].event_id).toBe(EVT25);
  });

  it("never reads another account's event, and an unknown id is none", async () => {
    for (const id of [EVT_OTHER, "00000000-0000-4000-8000-000000000999"]) {
      const { json } = await call({ name: "Mandi Goyn", eventId: id, guestKey: GUEST });
      expect(json.status, id).toBe("none");
      expect(json.events, id).toEqual([]);
    }
    expect(db.writes("shares")).toEqual([]);
  });

  it("refuses an eventId beside another scope, a date, or a non-uuid", async () => {
    const code = async (payload: unknown) => (await POST(req(payload))).status;
    expect(await code({ name: "Mandi Goyn", eventId: EVT25, query: "Appfolio", guestKey: GUEST })).toBe(400);
    expect(await code({ name: "Mandi Goyn", eventId: EVT25, anywhere: true, guestKey: GUEST })).toBe(400);
    expect(await code({ name: "Mandi Goyn", eventId: EVT25, spsEventId: SPS25, guestKey: GUEST })).toBe(400);
    expect(await code({ name: "Mandi Goyn", eventId: EVT25, date: "2025-08-06", guestKey: GUEST })).toBe(400);
    expect(await code({ name: "Mandi Goyn", eventId: "web", guestKey: GUEST })).toBe(400);
  });
});
