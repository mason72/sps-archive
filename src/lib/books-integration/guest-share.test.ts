import { describe, it, expect, vi, beforeEach } from "vitest";
import { verifyPassword } from "@/lib/shares/hash";
import { FakeBooksDb } from "./fake-db";
import {
  BooksIntegrationError,
  MAX_SLUG_GENERATIONS,
  booksPublicBaseUrl,
  guestShareSlug,
  parseGuestShareBody,
  resolveGuestShare,
  type BooksDb,
  type GuestShareInput,
} from "./guest-share";

const SECRET = "books-secret-0123456789abcdef";
const OWNER = "00000000-0000-4000-8000-00000000000a";
const STRANGER = "00000000-0000-4000-8000-00000000000b";
const EVT = "00000000-0000-4000-8000-0000000000e1";
const SPS_EVT = "11111111-1111-4111-8111-111111111111";
const GUEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const BASE = "https://app.pixeltrunk.com";
const NOW = new Date("2026-12-07T12:00:00Z");

const sps = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const img = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

let db: FakeBooksDb;
const selfieSearch = vi.fn(async () => true);

function seed(sharing: Record<string, unknown> = {}) {
  db = new FakeBooksDb();
  db.tables.events.push(
    { id: "web", slug: "tdp-website", user_id: OWNER, name: "TDP Website", settings: {}, created_at: "2026-01-01T00:00:00Z" },
    {
      id: EVT,
      slug: "acme-2026",
      user_id: OWNER,
      name: "Acme Summit",
      event_date: "2026-11-20",
      settings: { spsEventId: SPS_EVT, sharing },
      created_at: "2026-11-21T00:00:00Z",
    }
  );
  for (const n of [1, 2, 3]) {
    db.tables.images.push({ id: img(n), event_id: EVT, sps_image_id: sps(n) });
  }
  // The same SPS photo id, filed under a different event: never ours to share.
  db.tables.images.push({ id: img(99), event_id: "other-event", sps_image_id: sps(4) });
}

const input = (over: Partial<GuestShareInput> = {}): GuestShareInput => ({
  spsEventId: SPS_EVT,
  spsImageIds: [sps(1), sps(2)],
  guestKey: GUEST,
  label: null,
  ...over,
});

const run = (over: Partial<GuestShareInput> = {}, now = NOW) =>
  resolveGuestShare(db as unknown as BooksDb, input(over), {
    secret: SECRET,
    baseUrl: BASE,
    selfieSearch,
    now,
  });

beforeEach(() => {
  seed();
  selfieSearch.mockClear();
});

describe("parseGuestShareBody", () => {
  const good = { spsEventId: SPS_EVT, spsImageIds: [sps(1)], guestKey: GUEST };

  it("accepts the documented body, de-duplicates ids and trims the label", () => {
    const p = parseGuestShareBody({
      ...good,
      spsImageIds: [sps(1), sps(1).toUpperCase(), sps(2)],
      label: "  Amanda ",
    });
    expect(p).toEqual({
      ok: true,
      value: { spsEventId: SPS_EVT, spsImageIds: [sps(1), sps(2)], guestKey: GUEST, label: "Amanda" },
    });
    expect(parseGuestShareBody({ ...good, spsImageIds: [] })).toMatchObject({ ok: true });
    expect(parseGuestShareBody({ ...good, label: null })).toMatchObject({ ok: true, value: { label: null } });
  });

  it("refuses everything else", () => {
    const bad: unknown[] = [
      null,
      undefined,
      "x",
      [],
      {},
      { ...good, spsEventId: "nope" },
      { ...good, spsEventId: 3 },
      { ...good, spsImageIds: "x" },
      { ...good, spsImageIds: [sps(1), "nope"] },
      { ...good, spsImageIds: [sps(1), 7] },
      { ...good, spsImageIds: Array.from({ length: 501 }, (_, i) => sps(i)) },
      { ...good, guestKey: undefined },
      { ...good, guestKey: "short" },
      { ...good, guestKey: "x".repeat(129) },
      { ...good, guestKey: "guest.person@example.com" },
      { ...good, guestKey: "has spaces in the key value" },
      { ...good, label: 5 },
      { ...good, label: "x".repeat(81) },
    ];
    for (const b of bad) expect(parseGuestShareBody(b), JSON.stringify(b)?.slice(0, 80)).toMatchObject({ ok: false });
  });

  it("takes exactly 500 ids", () => {
    const p = parseGuestShareBody({ ...good, spsImageIds: Array.from({ length: 500 }, (_, i) => sps(i)) });
    expect(p.ok && p.value.spsImageIds.length).toBe(500);
  });
});

describe("booksPublicBaseUrl", () => {
  it("uses the configured address, and production when none is set", () => {
    expect(booksPublicBaseUrl({ NODE_ENV: "production" })).toBe(BASE);
    expect(booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: "https://staging.pixeltrunk.com/", NODE_ENV: "production" })).toBe(
      "https://staging.pixeltrunk.com"
    );
    expect(booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: "http://localhost:3002", NODE_ENV: "development" })).toBe(
      "http://localhost:3002"
    );
  });

  it("never hands a production build a local or non-https address", () => {
    for (const v of [
      "http://localhost:3002",
      "https://localhost:3002",
      "http://127.0.0.1:3000",
      "https://192.168.1.20",
      "https://10.0.0.5",
      "https://studio.local",
      "https://[::1]:3000",
      "http://app.pixeltrunk.com",
      "not a url",
    ]) {
      const out = booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: v, NODE_ENV: "production" });
      expect(out, v).toBe(BASE);
      expect(out).not.toMatch(/localhost|127\.0\.0\.1/);
    }
  });
});

describe("guestShareSlug", () => {
  it("is stable, and differs by event, guest, generation and secret", () => {
    const a = guestShareSlug(SECRET, EVT, GUEST);
    expect(a).toBe(guestShareSlug(SECRET, EVT, GUEST, 0));
    expect(a).toMatch(/^[A-Za-z0-9_-]{16}$/);
    const others = [
      guestShareSlug(SECRET, "another-event", GUEST),
      guestShareSlug(SECRET, EVT, GUEST + "0"),
      guestShareSlug(SECRET, EVT, GUEST, 1),
      guestShareSlug(SECRET + "x", EVT, GUEST),
    ];
    expect(new Set([a, ...others]).size).toBe(5);
    expect(() => guestShareSlug("", EVT, GUEST)).toThrow();
  });
});

describe("resolveGuestShare: finding the event", () => {
  it("answers event_not_on_pixeltrunk for an unknown SPS event, writing nothing", async () => {
    const out = await run({ spsEventId: "44444444-4444-4444-8444-444444444444" });
    expect(out.body).toEqual({ status: "event_not_on_pixeltrunk" });
    expect(db.writes("shares")).toEqual([]);
  });

  it("does not find another owner's event with the same SPS id", async () => {
    db.tables.events.find((e) => e.id === EVT)!.user_id = STRANGER;
    const out = await run();
    expect(out.body).toEqual({ status: "event_not_on_pixeltrunk" });
    expect(db.tables.shares).toEqual([]);
    // And no read of that event's photos either.
    expect(db.log.some(([, t]) => t === "images")).toBe(false);
  });

  it("is a 503 when there is no studio account to scope to", async () => {
    db.tables.events = db.tables.events.filter((e) => e.slug !== "tdp-website");
    await expect(run()).rejects.toMatchObject({ status: 503 });
    await expect(run()).rejects.toBeInstanceOf(BooksIntegrationError);
  });
});

describe("resolveGuestShare: the guest's share", () => {
  it("makes a selection share of exactly the mapped photos", async () => {
    const out = await run({ spsImageIds: [sps(2), sps(1), sps(4), sps(7)] });
    expect(out.body).toEqual({
      status: "ok",
      event: { id: EVT, name: "Acme Summit", eventDate: "2026-11-20" },
      share: {
        url: `${BASE}/gallery/${guestShareSlug(SECRET, EVT, GUEST)}`,
        imageCount: 2,
        passwordProtected: false,
        expiresAt: null,
      },
      gallery: null,
      // sps(4) exists only under another event; sps(7) nowhere.
      unmatchedCount: 2,
    });
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0]).toMatchObject({
      event_id: EVT,
      share_type: "selection",
      image_ids: [img(2), img(1)],
      is_active: true,
      password_hash: null,
      expires_at: null,
      allow_download: true,
      allow_favorites: true,
      custom_message: null,
    });
    expect(out.audit).toMatchObject({ ownerId: OWNER, eventId: EVT, created: true, matched: 2, unmatched: 2 });
  });

  it("is idempotent: a second call returns the same link and writes nothing", async () => {
    const first = await run();
    const writesAfterFirst = db.writes("shares").length;
    const second = await run();
    expect(second.body.share!.url).toBe(first.body.share!.url);
    expect(db.tables.shares).toHaveLength(1);
    expect(db.writes("shares").length).toBe(writesAfterFirst);
    expect(second.audit).toMatchObject({ created: false, updated: false, shareId: first.audit.shareId });
    // The same photos in another order are the same set.
    await run({ spsImageIds: [sps(2), sps(1)] });
    expect(db.writes("shares").length).toBe(writesAfterFirst);
  });

  it("updates the share when the guest's photo set changed, keeping the link", async () => {
    const first = await run({ spsImageIds: [sps(1), sps(2)] });
    const second = await run({ spsImageIds: [sps(2), sps(3)] });
    expect(second.body.share!.url).toBe(first.body.share!.url);
    expect(second.body.share!.imageCount).toBe(2);
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0].image_ids).toEqual([img(2), img(3)]);
    expect(second.audit).toMatchObject({ created: false, updated: true });
  });

  it("gives two guests two links", async () => {
    const a = await run();
    const b = await run({ guestKey: GUEST.replace(/^9/, "8") });
    expect(a.body.share!.url).not.toBe(b.body.share!.url);
    expect(db.tables.shares).toHaveLength(2);
  });

  it("answers no_photos_matched when nothing maps, and makes no share", async () => {
    for (const ids of [[], [sps(4), sps(8)]]) {
      const out = await run({ spsImageIds: ids });
      expect(out.body).toMatchObject({
        status: "no_photos_matched",
        event: { id: EVT },
        share: null,
        gallery: null,
        unmatchedCount: ids.length,
      });
    }
    expect(db.tables.shares).toEqual([]);
  });

  it("reads SPS ids in chunks of 100", async () => {
    await run({ spsImageIds: [sps(1), ...Array.from({ length: 249 }, (_, i) => sps(1000 + i))] });
    expect(db.log.filter(([op, t]) => op === "select" && t === "images")).toHaveLength(3);
  });

  it("takes the concurrent winner's row when the slug was claimed mid-request", async () => {
    const slug = guestShareSlug(SECRET, EVT, GUEST);
    db.beforeNextInsert = () => {
      db.tables.shares.push({
        id: "winner",
        slug,
        event_id: EVT,
        share_type: "selection",
        image_ids: [img(1)],
        password_hash: null,
        expires_at: null,
        is_active: true,
        created_at: NOW.toISOString(),
      });
    };
    const out = await run();
    expect(out.body.share!.url).toBe(`${BASE}/gallery/${slug}`);
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0].image_ids).toEqual([img(1), img(2)]);
    expect(out.audit).toMatchObject({ shareId: "winner", created: false, updated: true });
  });
});

describe("resolveGuestShare: the event's sharing rules", () => {
  it("inherits password, PIN, permissions and expiry, and never returns the password", async () => {
    seed({
      password: "hunter2-gallery",
      requirePinBulk: true,
      requirePinIndividual: true,
      downloadPin: "4821",
      allowDownload: false,
      allowFavorites: false,
      expiresAt: "2027-06-30T00:00:00.000Z",
      customMessage: "Welcome, Acme team!",
    });
    const out = await run();
    const row = db.tables.shares[0];
    expect(out.body.share).toMatchObject({ passwordProtected: true, expiresAt: "2027-06-30T00:00:00.000Z" });
    expect(await verifyPassword("hunter2-gallery", row.password_hash)).toBe(true);
    expect(row.password_hash).not.toContain("hunter2-gallery");
    expect(row).toMatchObject({
      download_pin: "4821",
      require_pin_bulk: true,
      require_pin_individual: true,
      allow_download: false,
      allow_favorites: false,
      expires_at: "2027-06-30T00:00:00.000Z",
      custom_message: null,
    });
    const wire = JSON.stringify(out);
    expect(wire).not.toContain("hunter2-gallery");
    expect(wire).not.toContain(row.password_hash);
    expect(wire).not.toContain("4821");
    expect(wire).not.toContain(GUEST);
  });

  it("never stores a PIN gate without a PIN", async () => {
    seed({ requirePinBulk: true, downloadPin: "" });
    await run();
    expect(db.tables.shares[0]).toMatchObject({ download_pin: null, require_pin_bulk: false });
  });

  it("leaves a share the owner switched off alone, and mints the next one", async () => {
    const first = await run();
    db.tables.shares[0].is_active = false;
    const second = await run();
    expect(second.body.status).toBe("ok");
    expect(second.body.share!.url).toBe(`${BASE}/gallery/${guestShareSlug(SECRET, EVT, GUEST, 1)}`);
    expect(second.body.share!.url).not.toBe(first.body.share!.url);
    expect(db.tables.shares.map((s) => s.is_active)).toEqual([false, true]);
    // And the new one is the idempotent answer from here on.
    expect((await run()).body.share!.url).toBe(second.body.share!.url);
    expect(db.tables.shares).toHaveLength(2);
  });

  it("stops rather than minting without end", async () => {
    for (let g = 0; g < MAX_SLUG_GENERATIONS; g++) {
      db.tables.shares.push({
        id: `dead-${g}`,
        slug: guestShareSlug(SECRET, EVT, GUEST, g),
        event_id: EVT,
        share_type: "selection",
        image_ids: [img(1)],
        is_active: false,
      });
    }
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(db.tables.shares).toHaveLength(MAX_SLUG_GENERATIONS);
  });

  it("makes no link once the event's own expiry has passed", async () => {
    seed({ expiresAt: "2026-12-01T00:00:00.000Z" });
    const out = await run();
    expect(out.body).toMatchObject({ status: "sharing_expired", share: null, unmatchedCount: 0 });
    expect(db.tables.shares).toEqual([]);
  });

  it("refuses a derived slug that somehow belongs to another event", async () => {
    db.tables.shares.push({
      id: "x",
      slug: guestShareSlug(SECRET, EVT, GUEST),
      event_id: "other-event",
      share_type: "selection",
      image_ids: [img(99)],
      is_active: true,
    });
    await expect(run()).rejects.toThrow(/different share/);
  });
});

describe("resolveGuestShare: the event's main gallery", () => {
  const full = (over: Record<string, unknown>) => ({
    id: `f-${String(over.slug)}`,
    event_id: EVT,
    share_type: "full",
    is_active: true,
    password_hash: null,
    expires_at: null,
    image_ids: null,
    ...over,
  });

  it("returns the newest active, unexpired full share and whether selfie search is on", async () => {
    db.tables.shares.push(
      full({ slug: "old-open", created_at: "2026-11-21T00:00:00Z" }),
      full({ slug: "newer-locked", created_at: "2026-11-25T00:00:00Z", password_hash: "pbkdf2:1:aa:bb" }),
      full({ slug: "newest-expired", created_at: "2026-11-30T00:00:00Z", expires_at: "2026-12-01T00:00:00Z" }),
      full({ slug: "newest-off", created_at: "2026-12-02T00:00:00Z", is_active: false }),
      full({ slug: "a-selection", created_at: "2026-12-03T00:00:00Z", share_type: "selection", image_ids: [img(1)] }),
      full({ slug: "other-events", created_at: "2026-12-04T00:00:00Z", event_id: "other-event" })
    );
    selfieSearch.mockResolvedValueOnce(false);
    const out = await run();
    expect(out.body.gallery).toEqual({
      url: `${BASE}/gallery/newer-locked`,
      passwordProtected: true,
      selfieSearch: false,
    });
    expect(selfieSearch).toHaveBeenCalledWith(db, EVT, expect.objectContaining({ selfieSearch: true }));
    expect(JSON.stringify(out)).not.toContain("pbkdf2:1:aa:bb");
  });

  it("comes back with no_photos_matched too, and is never created", async () => {
    db.tables.shares.push(full({ slug: "main", created_at: "2026-11-21T00:00:00Z" }));
    const out = await run({ spsImageIds: [] });
    expect(out.body).toMatchObject({
      status: "no_photos_matched",
      share: null,
      gallery: { url: `${BASE}/gallery/main`, passwordProtected: false, selfieSearch: true },
    });
    expect(db.tables.shares).toHaveLength(1);

    seed();
    expect((await run()).body.gallery).toBeNull();
    expect(db.tables.shares.every((s) => s.share_type === "selection")).toBe(true);
    expect(selfieSearch).toHaveBeenCalledTimes(1);
  });
});

describe("resolveGuestShare: a failed read is an error, never 'no photos'", () => {
  const boom = { message: "upstream request timeout" };

  it.each([
    ["events", "select"],
    ["images", "select"],
    ["shares", "select"],
    ["shares", "insert"],
  ])("throws when %s %s fails", async (table, op) => {
    db.failNext = { op, table, error: boom };
    await expect(run()).rejects.toMatchObject(boom);
    expect(db.tables.shares).toEqual([]);
  });

  it("throws when the photo-set update fails", async () => {
    await run();
    db.failNext = { op: "update", table: "shares", error: boom };
    await expect(run({ spsImageIds: [sps(3)] })).rejects.toMatchObject(boom);
  });

  it("throws on a failed read in the second chunk, not just the first", async () => {
    const ids = [sps(1), ...Array.from({ length: 150 }, (_, i) => sps(1000 + i))];
    let imageReads = 0;
    const realFrom = db.from.bind(db);
    db.from = (table: string) => {
      if (table === "images" && ++imageReads === 2) db.failNext = { op: "select", table: "images", error: boom };
      return realFrom(table);
    };
    await expect(run({ spsImageIds: ids })).rejects.toMatchObject(boom);
    expect(db.tables.shares).toEqual([]);
  });
});
