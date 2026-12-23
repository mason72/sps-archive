import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * What a picks link may show, checked against a small in-memory database that
 * applies the filters the code sends (a mock that ignored them would pass even
 * if a filter were dropped).
 */

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  failing: null as string | null,
  objects: [] as string[],
  bytes: null as Buffer | null,
  user: "me" as string | null,
  allowed: true,
  keys: [] as string[],
}));

function from(table: string) {
  const filters: ((r: Row) => boolean)[] = [];
  let change: Row | null = null;
  let added: Row | null = null;
  const run = () => {
    if (h.failing === table) return { data: null, error: { message: "boom" } };
    if (added) {
      (h.tables[table] ??= []).push(added);
      return { data: [added], error: null };
    }
    const data = (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
    if (change) data.forEach((r) => Object.assign(r, change));
    return { data, error: null };
  };
  const q = {
    select: () => q,
    order: () => q,
    limit: () => q,
    update: (v: Row) => ((change = v), q),
    insert: (v: Row) => ((added = { id: "new", is_active: true, ...v }), q),
    single: async () => {
      const { data, error } = run();
      return { data: data?.[0] ?? null, error };
    },
    eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
    in: (k: string, v: unknown[]) => (filters.push((r) => v.includes(r[k])), q),
    maybeSingle: async () => {
      const { data, error } = run();
      return { data: data?.[0] ?? null, error };
    },
    then: (ok: (v: unknown) => unknown) => Promise.resolve(run()).then(ok),
  };
  return q;
}
const db = { from } as never;

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from }) }));
vi.mock("@/lib/auth/helpers", () => ({
  getAuthUser: async () =>
    h.user
      ? { user: { id: h.user }, supabase: { from }, error: null }
      : { user: null, supabase: { from }, error: new Response(null, { status: 401 }) },
}));
vi.mock("@/lib/security/rate-limit", () => ({ checkAuthRateLimit: async () => h.allowed, clientIp: () => "ip" }));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn() }));
vi.mock("@/lib/r2/client", async (actual) => ({
  ...(await actual<typeof import("@/lib/r2/client")>()),
  getCachedThumbnailUrl: async (key: string) => `signed:${key}`,
  getObjectBuffer: async (key: string) => (h.objects.push(key), h.bytes ?? Buffer.from("not an image")),
}));

import { MAX_PICKS, eventFacts, loadPickPhotos, parsePicksInput, photoRef } from "./resolve";
import { notIn, spreadAcrossGalleries } from "./spread";
import { GET as photoRoute } from "@/app/picks/[slug]/photo/[ref]/route";
import { GET as logoRoute } from "@/app/picks/[slug]/logo/route";
import { GET as listRoute, POST as createRoute } from "@/app/api/picks/route";
import { GET as openRoute, PATCH as editRoute } from "@/app/api/picks/[id]/route";
import { POST as trayRoute } from "@/app/api/picks/tray/route";
import { loadPublicPicks } from "./public";
import sharp from "sharp";

const image = (id: string, event_id: string, extra: Row = {}): Row => ({
  id,
  event_id,
  r2_key: `events/${event_id}/originals/Jane Doe_${id}.jpg`,
  width: 3,
  height: 2,
  dominant_color: "#112233",
  media_type: "image",
  thumbnail_generated: true,
  is_cover_upload: false,
  ...extra,
});

beforeEach(() => {
  h.failing = null;
  h.objects = [];
  h.bytes = null;
  h.user = "me";
  h.allowed = true;
  h.tables = {
    events: [
      { id: "open", user_id: "me", name: "Open", settings: null },
      { id: "also", user_id: "me", name: "Also", settings: { sharing: { password: "" } } },
      { id: "pw", user_id: "me", name: "Settings password", settings: { sharing: { password: "x" } } },
      { id: "sharepw", user_id: "me", name: "Share password", settings: {} },
      { id: "pin", user_id: "me", name: "Pinned", settings: {} },
      { id: "theirs", user_id: "someone", name: "Theirs", settings: null },
    ],
    shares: [
      { event_id: "sharepw", share_type: "full", is_active: true, password_hash: "h" },
      { event_id: "also", share_type: "full", is_active: false, password_hash: "h" },
      { event_id: "open", share_type: "full", is_active: true, password_hash: null },
      { event_id: "pin", share_type: "full", is_active: true, password_hash: null, require_pin_individual: true },
    ],
    images: [
      image("a", "open"),
      image("b", "also"),
      image("locked1", "pw"),
      image("locked2", "sharepw"),
      image("pinned", "pin"),
      image("foreign", "theirs"),
      image("logo", "open", { is_cover_upload: true }),
      image("raw", "open", { thumbnail_generated: false }),
    ],
    picks: [
      { id: "p1", user_id: "me", slug: "live", is_active: true, image_ids: ["a", "locked1", "pinned"] },
      { id: "p2", user_id: "me", slug: "off", is_active: false, image_ids: ["a"] },
    ],
  };
});

describe("loadPickPhotos", () => {
  it("keeps the owner's order and drops everything that may not be shared", async () => {
    const got = await loadPickPhotos(db, "me", ["b", "locked1", "locked2", "foreign", "logo", "raw", "gone", "a", "b"]);
    expect(got.map((p) => p.id)).toEqual(["b", "a"]);
  });

  it.each(["images", "events", "shares"])("throws when %s can't be read, never guessing", async (table) => {
    h.failing = table;
    await expect(loadPickPhotos(db, "me", ["a"])).rejects.toBeTruthy();
  });

  it("knows a gallery is locked from either place a password lives", async () => {
    const facts = await eventFacts(db, "me", ["open", "also", "pw", "sharepw", "theirs"]);
    expect([...facts].map(([id, f]) => [id, f.locked])).toEqual([
      ["open", false],
      ["also", false],
      ["pw", true],
      ["sharepw", true],
    ]);
  });
});

describe("photoRef", () => {
  it("differs per link and says nothing about the photo", () => {
    expect(photoRef("p1", "a")).toMatch(/^[0-9a-f]{20}$/);
    expect(photoRef("p1", "a")).not.toBe(photoRef("p2", "a"));
  });
});

describe("the photo address", () => {
  const get = (slug: string, ref: string, s = "md") =>
    photoRoute(new NextRequest(`https://app.pixeltrunk.com/picks/${slug}/photo/${ref}?s=${s}`), {
      params: Promise.resolve({ slug, ref }),
    });

  it("serves a photo on a live link without naming its file", async () => {
    const res = await get("live", photoRef("p1", "a"));
    expect(res.status).toBe(200);
    expect(JSON.stringify([...res.headers])).not.toContain("Jane");
    expect(h.objects).toHaveLength(1);
  });

  it("falls back to the 800px copy when the original can't be drawn", async () => {
    const res = await get("live", photoRef("p1", "a"), "xl");
    expect(res.status).toBe(200);
    expect(h.objects.at(-1)).toContain("/thumb-lg/");
  });

  it.each([
    ["a link that is turned off", "off", photoRef("p2", "a")],
    ["a gallery locked after sharing", "live", photoRef("p1", "locked1")],
    ["another link's address for the photo", "live", photoRef("p2", "a")],
    ["a raw image id", "live", "a"],
    ["no such link", "nope", photoRef("p1", "a")],
  ])("refuses %s and reads nothing from storage", async (_name, slug, ref) => {
    const res = await get(slug, ref);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.objects).toEqual([]);
  });
});

describe("parsePicksInput", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  it("trims, removes repeats and keeps the order", () => {
    expect(parsePicksInput({ title: " Snow ", note: " ", imageIds: [id(2), id(1), id(2)] })).toEqual({
      ok: true,
      value: { title: "Snow", note: null, imageIds: [id(2), id(1)] },
    });
  });
  it.each([
    [null],
    [[]],
    [{ title: "  " }],
    [{ title: "x".repeat(121) }],
    [{ note: "x".repeat(601) }],
    [{ imageIds: [] }],
    [{ imageIds: ["x"] }],
    [{ imageIds: Array.from({ length: MAX_PICKS + 1 }, (_, i) => id(i)) }],
  ])("refuses %j", (body) => {
    expect(parsePicksInput(body).ok).toBe(false);
  });
});

describe("spreadAcrossGalleries", () => {
  it("puts a few from each gallery first and loses nothing", () => {
    const r = ["x1", "x2", "x3", "y1", "x4", "z1"].map((id) => ({ id, eventId: id[0] }));
    expect(spreadAcrossGalleries(r, 2).map((p) => p.id)).toEqual(["x1", "x2", "y1", "z1", "x3", "x4"]);
  });
});

describe("full screen", () => {
  const get = (query: string, id = "a") =>
    photoRoute(new NextRequest(`https://app.pixeltrunk.com/picks/live/photo/${photoRef("p1", id)}${query}`), {
      params: Promise.resolve({ slug: "live", ref: photoRef("p1", id) }),
    });
  const camera = () =>
    sharp({ create: { width: 3000, height: 1500, channels: 3, background: "#884422" } })
      .withExif({ IFD0: { Artist: "Jane Doe", Copyright: "Secret Client" } })
      .jpeg()
      .toBuffer();

  it("draws 2,000 px with the camera metadata gone", async () => {
    h.bytes = await camera();
    expect((await sharp(h.bytes).metadata()).exif).toBeTruthy();
    const res = await get("?s=xl");
    const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    expect([meta.width, meta.height, meta.exif]).toEqual([2000, 1000, undefined]);
    expect(h.objects[0]).toContain("/originals/");
  });

  it("never opens the original of a gallery with a per-photo download PIN", async () => {
    const res = await get("?s=xl", "pinned");
    expect(res.status).toBe(200);
    expect(h.objects).toHaveLength(1);
    expect(h.objects[0]).toContain("/thumb-lg/");
  });

  it.each(["", "?s=xl&x=1", "?s=full", "?x=1&s=md", "?s=md&s=xl"])("answers no other address: %s", async (query) => {
    expect((await get(query)).status).toBe(404);
    expect(h.objects).toEqual([]);
  });

  it("stops redrawing for a visitor over the limit", async () => {
    h.allowed = false;
    expect((await get("?s=xl")).status).toBe(429);
    expect(h.objects).toEqual([]);
  });
});

describe("a gallery with a live overlay", () => {
  const EV = "00000000-0000-4000-8000-0000000000e1";
  const A = "00000000-0000-4000-8000-0000000000b1";
  const BARE = "00000000-0000-4000-8000-0000000000b2";
  it("gives the branded copy, and holds back a photo that has none", async () => {
    const hash = "0123456789abcdef";
    const settings = {
      overlay: { enabled: true, mode: "band", anchor: "b", png: { key: `events/${EV}/branding/overlay.1.png`, width: 900, height: 200 } },
    };
    h.tables.events = [{ id: EV, user_id: "me", name: "Branded", settings }];
    h.tables.images = [image(A, EV, { overlay_hash: hash }), image(BARE, EV)];
    const got = await loadPickPhotos(db, "me", [A, BARE]);
    expect(got.map((p) => p.id)).toEqual([A]);
    for (const key of [got[0].md, got[0].lg, got[0].full]) expect(key).toContain(`/branded/${hash}/`);
  });
});

describe("what a visitor is told", () => {
  it("is exactly this and nothing else", async () => {
    h.tables.user_profiles = [
      { user_id: "me", business_name: "Two Dudes", logo_url: "branding/me/logo-1", website: "javascript:alert(1)" },
    ];
    Object.assign(h.tables.picks[0], { title: "Snow", note: null });
    const picks = await loadPublicPicks("live");
    expect(picks?.view).toEqual({
      title: "Snow",
      note: null,
      business: { name: "Two Dudes", hasLogo: true, website: "https://javascript:alert(1)" },
      photos: [
        { ref: photoRef("p1", "a"), width: 3, height: 2, color: "#112233" },
        { ref: photoRef("p1", "pinned"), width: 3, height: 2, color: "#112233" },
      ],
    });
  });

  it("is nothing at all for a link that is off", async () => {
    expect(await loadPublicPicks("off")).toBeNull();
    const res = await logoRoute(new Request("https://app.pixeltrunk.com/picks/off/logo"), {
      params: Promise.resolve({ slug: "off" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("the owner's routes", () => {
  const P1 = "00000000-0000-4000-8000-0000000000a1";
  const A = "00000000-0000-4000-8000-0000000000b1";
  const F = "00000000-0000-4000-8000-0000000000b2";
  const LOCK = "00000000-0000-4000-8000-0000000000b3";
  const at = (id: string) => ({ params: Promise.resolve({ id }) });
  const send = (body: unknown) =>
    new NextRequest("https://app.pixeltrunk.com/api/picks", { method: "POST", body: JSON.stringify(body) });
  const link = () => h.tables.picks.find((p) => p.id === P1)!;

  beforeEach(() => {
    h.tables.images = [image(A, "open"), image(F, "theirs"), image(LOCK, "pw")];
    h.tables.picks = [
      { id: P1, user_id: "me", slug: "s", title: "Mine", note: null, is_active: true, view_count: 0, image_ids: [A, LOCK] },
    ];
  });

  it("show another account nothing and change nothing for it", async () => {
    h.user = "someone";
    expect((await (await listRoute()).json()).picks).toEqual([]);
    expect((await openRoute(send({}), at(P1))).status).toBe(404);
    expect((await editRoute(send({ title: "Stolen", isActive: false }), at(P1))).status).toBe(404);
    expect(link()).toMatchObject({ title: "Mine", is_active: true });
  });

  it("refuse anyone signed out", async () => {
    h.user = null;
    const all = [listRoute(), createRoute(send({})), openRoute(send({}), at(P1)), editRoute(send({}), at(P1)), trayRoute(send({}))];
    expect((await Promise.all(all)).map((r) => r.status)).toEqual([401, 401, 401, 401, 401]);
  });

  it("say how many photos are hidden, and a title fix keeps them", async () => {
    const opened = await (await openRoute(send({}), at(P1))).json();
    expect([opened.photos.length, opened.hidden]).toEqual([1, 1]);
    expect((await editRoute(send({ title: "Fixed" }), at(P1))).status).toBe(200);
    expect(link()).toMatchObject({ title: "Fixed", image_ids: [A, LOCK] });
  });

  it("refuse a photo that isn't theirs or is locked, and name it", async () => {
    for (const bad of [F, LOCK]) {
      for (const res of [
        await createRoute(send({ title: "x", imageIds: [A, bad] })),
        await editRoute(send({ imageIds: [A, bad] }), at(P1)),
      ]) {
        expect(res.status).toBe(400);
        expect((await res.json()).unavailable).toEqual([bad]);
      }
    }
    expect(h.tables.picks).toHaveLength(1);
  });

  it("say when the saved link is turned off", async () => {
    link().is_active = false;
    expect(await (await editRoute(send({ title: "Off" }), at(P1))).json()).toMatchObject({ isActive: false });
  });

  it("answer 404 for an id that isn't one, and 400 for a switch that isn't one", async () => {
    expect((await openRoute(send({}), at("-".repeat(36)))).status).toBe(404);
    expect((await editRoute(send({ isActive: "no" }), at(P1))).status).toBe(400);
  });

  it("give a kept tray back without photos this account can't share", async () => {
    const res = await (await trayRoute(send({ imageIds: [LOCK, F, A] }))).json();
    expect(res.photos.map((p: { id: string }) => p.id)).toEqual([A]);
  });
});

describe("notIn", () => {
  it("leaves out a photo the other list shows, even under another id", () => {
    const r = (id: string, eventId: string, filename: string) => ({ id, eventId, filename });
    const out = notIn([r("1", "e1", "a.jpg")], [r("2", "e1", "a.jpg"), r("3", "e2", "a.jpg"), r("4", "e1", "b.jpg")]);
    expect(out.map((x) => x.id)).toEqual(["3", "4"]);
  });
});
