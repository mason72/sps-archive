import { describe, it, expect, vi, beforeEach } from "vitest";
import { hashPassword, verifyPassword } from "@/lib/shares/hash";
import { FakeBooksDb } from "./fake-db";
import { isBooksGuestSlug } from "./marker";
import {
  BooksIntegrationError,
  BooksShareWriteError,
  MAX_GUEST_SHARE_IMAGES,
  booksPublicBaseUrl,
  guestShareSlug,
  parseGuestShareBody,
  resolveGuestShare,
  type BooksDb,
  type GuestShareInput,
} from "./guest-share";

const SECRET = "books-slug-secret-0123456789abcdef";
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
    db.tables.images.push({
      id: img(n),
      event_id: EVT,
      sps_image_id: sps(n),
      thumbnail_generated: true,
      is_cover_upload: false,
    });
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
    slugSecret: SECRET,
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
      { ...good, spsImageIds: Array.from({ length: 201 }, (_, i) => sps(i)) },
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

  it("takes exactly 200 ids, and refuses 201 with a reason code", () => {
    expect(MAX_GUEST_SHARE_IMAGES).toBe(200);
    const p = parseGuestShareBody({ ...good, spsImageIds: Array.from({ length: 200 }, (_, i) => sps(i)) });
    expect(p.ok && p.value.spsImageIds.length).toBe(200);
    const over = parseGuestShareBody({ ...good, spsImageIds: Array.from({ length: 201 }, (_, i) => sps(i)) });
    expect(over).toMatchObject({ ok: false, code: "too_many_photos" });
    expect(!over.ok && over.error).toMatch(/at most 200/);
    // Every other refusal carries the general code.
    expect(parseGuestShareBody({ ...good, spsEventId: "nope" })).toMatchObject({ ok: false, code: "invalid_body" });
  });
});

describe("booksPublicBaseUrl", () => {
  it("is production when nothing is set, and the configured address outside a production build", () => {
    expect(booksPublicBaseUrl({ NODE_ENV: "production" })).toBe(BASE);
    expect(booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: "  ", NODE_ENV: "production" })).toBe(BASE);
    expect(booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: "http://localhost:3002", NODE_ENV: "development" })).toBe(
      "http://localhost:3002"
    );
  });

  it("answers a production build with the production address only", () => {
    for (const v of [BASE, `${BASE}/`, "https://APP.pixeltrunk.com", `${BASE}/some/path`]) {
      expect(booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: v, NODE_ENV: "production" }), v).toBe(BASE);
    }
  });

  it("refuses every other address in a production build, never falling back to a link", () => {
    for (const v of [
      "https://staging.pixeltrunk.com",
      "https://pixeltrunk-git-some-branch.vercel.app",
      "https://app.pixeltrunk.com.evil.example",
      "https://evil.example/app.pixeltrunk.com",
      "http://app.pixeltrunk.com",
      "https://app.pixeltrunk.com:8443",
      "http://localhost:3002",
      "https://localhost:3002",
      "http://127.0.0.1:3000",
      "https://192.168.1.20",
      "https://studio.local",
      "not a url",
    ]) {
      let thrown: unknown = null;
      try {
        booksPublicBaseUrl({ NEXT_PUBLIC_APP_URL: v, NODE_ENV: "production" });
      } catch (e) {
        thrown = e;
      }
      expect(thrown, v).toBeInstanceOf(BooksIntegrationError);
      expect((thrown as BooksIntegrationError).status).toBe(503);
    }
  });
});

describe("guestShareSlug", () => {
  it("is stable, marked as a Books slug, and differs by event, guest and secret", () => {
    const a = guestShareSlug(SECRET, EVT, GUEST);
    expect(a).toBe(guestShareSlug(SECRET, EVT, GUEST));
    expect(a).toMatch(/^bk-[A-Za-z0-9_-]{16}$/);
    expect(isBooksGuestSlug(a)).toBe(true);
    const others = [
      guestShareSlug(SECRET, "another-event", GUEST),
      guestShareSlug(SECRET, EVT, GUEST + "0"),
      guestShareSlug(SECRET + "x", EVT, GUEST),
    ];
    expect(new Set([a, ...others]).size).toBe(4);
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

describe("resolveGuestShare: a slug claimed mid-request by a share that is off", () => {
  it("answers link_disabled and leaves the winner's row alone", async () => {
    const slug = guestShareSlug(SECRET, EVT, GUEST);
    db.beforeNextInsert = () => {
      db.tables.shares.push({
        id: "winner", slug, event_id: EVT, share_type: "selection", image_ids: [img(1)],
        password_hash: null, expires_at: null, is_active: false, created_at: NOW.toISOString(),
      });
    };
    const out = await run();
    expect(out.body).toEqual({ status: "link_disabled" });
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0]).toMatchObject({ is_active: false, image_ids: [img(1)] });
  });
});

describe("resolveGuestShare: the event's sharing rules", () => {
  it("inherits password, permissions and expiry but never the download PIN, and never returns the password", async () => {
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
      // Mason, 2026-12-07: a guest's own photos need no PIN, even when the gallery does.
      download_pin: null,
      require_pin_bulk: false,
      require_pin_individual: false,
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

  it("never mints over a share the owner switched off: link_disabled, nothing written", async () => {
    await run();
    db.tables.shares[0].is_active = false;
    const writes = db.writes("shares").length;
    const second = await run({ spsImageIds: [sps(3)] });
    // Nothing about the event or its main gallery rides along either.
    expect(second.body).toEqual({ status: "link_disabled" });
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0]).toMatchObject({ is_active: false, image_ids: [img(1), img(2)] });
    expect(db.writes("shares").length).toBe(writes);
    expect(second.audit).toMatchObject({ created: false, updated: false });
    // And it stays the answer, however often Books asks.
    expect((await run()).body).toEqual({ status: "link_disabled" });
    expect(db.tables.shares).toHaveLength(1);
  });

  it("never mints over a share past its OWN expiry, even when the event has none now", async () => {
    await run();
    db.tables.shares[0].expires_at = "2026-12-01T00:00:00.000Z";
    const writes = db.writes("shares").length;
    const out = await run({ spsImageIds: [sps(3)] });
    expect(out.body).toEqual({ status: "link_disabled" });
    expect(db.tables.shares).toHaveLength(1);
    expect(db.tables.shares[0]).toMatchObject({ expires_at: "2026-12-01T00:00:00.000Z", image_ids: [img(1), img(2)] });
    expect(db.writes("shares").length).toBe(writes);
  });

  it("answers link_disabled when the owner switches the share off mid-request (the update matches no row)", async () => {
    await run();
    db.beforeNextUpdate = () => {
      db.tables.shares[0].is_active = false;
    };
    const out = await run({ spsImageIds: [sps(3)] });
    expect(out.body).toEqual({ status: "link_disabled" });
    expect(out.audit.updated).toBe(false);
    // The switched-off share was not rewritten behind the owner's back.
    expect(db.updates.at(-1)).toMatchObject({ table: "shares", ids: [] });
    expect(db.tables.shares[0]).toMatchObject({ is_active: false, image_ids: [img(1), img(2)] });
  });

  it("answers link_disabled, not no_photos_matched, when no photo maps for a switched-off or expired link", async () => {
    db.tables.shares.push({
      id: "main", slug: "mainfull01", event_id: EVT, share_type: "full", is_active: true,
      password_hash: null, expires_at: null, image_ids: null, created_at: "2026-11-21T00:00:00Z",
    });
    await run();
    const guest = db.tables.shares.find((s) => s.share_type === "selection")!;
    const writes = db.writes("shares").length;
    for (const off of [{ is_active: false, expires_at: null }, { is_active: true, expires_at: "2026-12-01T00:00:00.000Z" }]) {
      Object.assign(guest, off);
      for (const ids of [[], [sps(4), sps(8)]]) {
        const out = await run({ spsImageIds: ids });
        // No event, and above all no link to the whole gallery.
        expect(out.body).toEqual({ status: "link_disabled" });
        expect(JSON.stringify(out.body)).not.toContain("mainfull01");
      }
    }
    expect(db.writes("shares").length).toBe(writes);
    // Control: the same empty request for a guest whose link is on is still "no photos", with the gallery.
    Object.assign(guest, { is_active: true, expires_at: null });
    expect((await run({ spsImageIds: [] })).body).toMatchObject({
      status: "no_photos_matched",
      gallery: { url: `${BASE}/gallery/mainfull01` },
    });
  });

  it("answers sharing_expired, not no_photos_matched, when no photo maps and the event's expiry has passed", async () => {
    seed({ expiresAt: "2026-12-01T00:00:00.000Z" });
    // A whole-event share that is still open on its own terms.
    db.tables.shares.push({
      id: "main", slug: "mainfull01", event_id: EVT, share_type: "full", is_active: true,
      password_hash: null, expires_at: null, image_ids: null, created_at: "2026-11-21T00:00:00Z",
    });
    for (const ids of [[], [sps(4)], [sps(1)]]) {
      const out = await run({ spsImageIds: ids });
      expect(out.body).toMatchObject({ status: "sharing_expired", share: null, gallery: null });
      expect(JSON.stringify(out.body)).not.toContain("mainfull01");
    }
    expect(db.tables.shares).toHaveLength(1);
    expect(selfieSearch).not.toHaveBeenCalled();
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

  it("refuses a derived slug that somehow is not a selection share", async () => {
    db.tables.shares.push({
      id: "x",
      slug: guestShareSlug(SECRET, EVT, GUEST),
      event_id: EVT,
      share_type: "full",
      image_ids: null,
      is_active: true,
    });
    await expect(run()).rejects.toThrow(/different share/);
    // The whole-event share was not turned into this guest's link.
    expect(db.writes("shares")).toEqual([]);
    expect(db.tables.shares[0]).toMatchObject({ share_type: "full", image_ids: null });
  });
});

describe("resolveGuestShare: an existing share follows the event's rules as they are now", () => {
  const setSharing = (sharing: Record<string, unknown>) => {
    db.tables.events.find((e) => e.id === EVT)!.settings = { spsEventId: SPS_EVT, sharing };
  };

  it("takes on a password the event gained, re-hashes a changed one, and leaves an unchanged one alone", async () => {
    await run();
    expect(db.tables.shares[0].password_hash).toBeNull();

    setSharing({ password: "first-password" });
    const gained = await run();
    const hash1 = db.tables.shares[0].password_hash as string;
    expect(await verifyPassword("first-password", hash1)).toBe(true);
    expect(gained.body.share).toMatchObject({ passwordProtected: true });
    expect(gained.audit.updated).toBe(true);

    // Same password again: verified against the stored hash, nothing written.
    const writes = db.writes("shares").length;
    const same = await run();
    expect(db.writes("shares").length).toBe(writes);
    expect(db.tables.shares[0].password_hash).toBe(hash1);
    expect(same.audit.updated).toBe(false);

    setSharing({ password: "second-password" });
    await run();
    const hash2 = db.tables.shares[0].password_hash as string;
    expect(hash2).not.toBe(hash1);
    expect(await verifyPassword("second-password", hash2)).toBe(true);
    expect(await verifyPassword("first-password", hash2)).toBe(false);
  });

  it("drops the password when the event no longer has one", async () => {
    seed({ password: "hunter2-gallery" });
    await run();
    expect(db.tables.shares[0].password_hash).toBeTruthy();
    setSharing({});
    const out = await run();
    expect(db.tables.shares[0].password_hash).toBeNull();
    expect(out.body.share).toMatchObject({ passwordProtected: false });
  });

  it("keeps a stored hash that verifies the event password, whatever its salt", async () => {
    seed({ password: "hunter2-gallery" });
    await run();
    const stored = await hashPassword("hunter2-gallery");
    db.tables.shares[0].password_hash = stored;
    const writes = db.writes("shares").length;
    await run();
    expect(db.writes("shares").length).toBe(writes);
    expect(db.tables.shares[0].password_hash).toBe(stored);
  });

  it("clears a download PIN that got onto the share, whatever the event's settings say", async () => {
    setSharing({ downloadPin: "4821", requirePinBulk: true, requirePinIndividual: true });
    await run();
    // As the event's PIN write-through used to leave it.
    Object.assign(db.tables.shares[0], { download_pin: "4821", require_pin_bulk: true, require_pin_individual: true });
    const out = await run();
    expect(db.tables.shares[0]).toMatchObject({
      download_pin: null,
      require_pin_bulk: false,
      require_pin_individual: false,
      image_ids: [img(1), img(2)],
    });
    expect(out.audit.updated).toBe(true);
    // Each field on its own, so no one of the three can be left behind.
    for (const field of [{ download_pin: "4821" }, { require_pin_bulk: true }, { require_pin_individual: true }]) {
      Object.assign(db.tables.shares[0], field);
      await run();
      expect(db.tables.shares[0]).toMatchObject({ download_pin: null, require_pin_bulk: false, require_pin_individual: false });
    }
  });

  it("re-syncs expiry and permissions, and stays PIN-free when the event gains a PIN", async () => {
    await run();
    expect(db.tables.shares[0]).toMatchObject({
      expires_at: null,
      allow_download: true,
      allow_favorites: true,
      download_pin: null,
      require_pin_bulk: false,
      require_pin_individual: false,
    });
    setSharing({
      expiresAt: "2027-06-30T00:00:00.000Z",
      allowDownload: false,
      allowFavorites: false,
      downloadPin: "4821",
      requirePinBulk: true,
      requirePinIndividual: true,
    });
    const out = await run();
    expect(db.tables.shares[0]).toMatchObject({
      expires_at: "2027-06-30T00:00:00.000Z",
      allow_download: false,
      allow_favorites: false,
      download_pin: null,
      require_pin_bulk: false,
      require_pin_individual: false,
      image_ids: [img(1), img(2)],
    });
    expect(out.body.share).toMatchObject({ expiresAt: "2027-06-30T00:00:00.000Z" });
    expect(out.audit.updated).toBe(true);
    expect(JSON.stringify(out)).not.toContain("4821");

    // Only what differs is written: the next call writes nothing.
    const writes = db.writes("shares").length;
    await run();
    expect(db.writes("shares").length).toBe(writes);

    // And the rules come off again when the event drops them.
    setSharing({});
    await run();
    expect(db.tables.shares[0]).toMatchObject({
      expires_at: null,
      allow_download: true,
      allow_favorites: true,
      download_pin: null,
      require_pin_bulk: false,
      require_pin_individual: false,
    });
  });

  it("answers sharing_expired for an existing share once the event's expiry has passed, writing nothing", async () => {
    const first = await run();
    setSharing({ expiresAt: "2026-12-01T00:00:00.000Z", password: "added-later" });
    const writes = db.writes("shares").length;
    const out = await run({ spsImageIds: [sps(3)] });
    expect(out.body).toMatchObject({ status: "sharing_expired", share: null });
    expect(JSON.stringify(out.body)).not.toContain(first.body.share!.url);
    expect(db.writes("shares").length).toBe(writes);
    expect(db.tables.shares[0]).toMatchObject({ image_ids: [img(1), img(2)], password_hash: null });
  });
});

describe("resolveGuestShare: links minted from the guest's share", () => {
  const child = (id: string, image_ids: string[], over: Record<string, unknown> = {}) => ({
    id,
    slug: `child-${id}`,
    event_id: EVT,
    share_type: "selection",
    image_ids,
    is_active: true,
    parent_share_id: db.tables.shares[0].id,
    ...over,
  });

  it("lose the photos the guest's share lost; a child left with none is switched off", async () => {
    await run({ spsImageIds: [sps(1), sps(2), sps(3)] });
    db.tables.shares.push(
      child("keeps-both", [img(2), img(3)]),
      child("loses-one", [img(1), img(2)]),
      child("loses-all", [img(1)]),
      child("already-off", [img(1), img(3)], { is_active: false }),
      // Somebody else's child, holding the removed photo: not ours to touch.
      child("other-parent", [img(1)], { parent_share_id: "some-other-share" })
    );
    const out = await run({ spsImageIds: [sps(2), sps(3)] });
    expect(out.body.status).toBe("ok");
    const by = (id: string) => db.tables.shares.find((s) => s.id === id)!;
    expect(by("keeps-both")).toMatchObject({ image_ids: [img(2), img(3)], is_active: true });
    expect(by("loses-one")).toMatchObject({ image_ids: [img(2)], is_active: true });
    expect(by("loses-all")).toMatchObject({ image_ids: [], is_active: false });
    // A switched-off child is narrowed too, so switching it back on shows nothing removed.
    expect(by("already-off")).toMatchObject({ image_ids: [img(3)], is_active: false });
    expect(by("other-parent")).toMatchObject({ image_ids: [img(1)], is_active: true });
    // No removed photo is left on any link that came from this guest's share.
    const parentId = db.tables.shares[0].id;
    for (const s of db.tables.shares.filter((x) => x.parent_share_id === parentId)) {
      expect(s.image_ids).not.toContain(img(1));
    }
  });

  it("are finished by the next call when an earlier narrowing failed half way", async () => {
    await run({ spsImageIds: [sps(1), sps(2)] });
    db.tables.shares.push(child("c1", [img(1), img(2)]));
    // The parent update lands; the child update fails.
    let updates = 0;
    const realFrom = db.from.bind(db);
    db.from = (table: string) => {
      const b = realFrom(table);
      const realUpdate = b.update.bind(b);
      b.update = (patch: Record<string, unknown>) => {
        if (++updates === 2) db.failNext = { op: "update", table: "shares", error: { message: "timeout" } };
        return realUpdate(patch);
      };
      return b;
    };
    await expect(run({ spsImageIds: [sps(2)] })).rejects.toBeInstanceOf(BooksShareWriteError);
    expect(db.tables.shares[0].image_ids).toEqual([img(2)]);
    expect(db.tables.shares[1].image_ids).toEqual([img(1), img(2)]);
    // Same request again: the parent needs no write, the child is still narrowed.
    db.from = realFrom;
    await run({ spsImageIds: [sps(2)] });
    expect(db.tables.shares[1].image_ids).toEqual([img(2)]);
  });

  it("writes nothing when every child is already inside the set", async () => {
    await run();
    db.tables.shares.push(child("c1", [img(1)]));
    const writes = db.writes("shares").length;
    await run();
    expect(db.writes("shares").length).toBe(writes);
  });
});

describe("resolveGuestShare: imageCount is what the gallery will show", () => {
  it("leaves out a photo with no thumbnail yet and a cover upload, but still shares them", async () => {
    db.tables.images.find((i) => i.id === img(2))!.thumbnail_generated = false;
    db.tables.images.find((i) => i.id === img(3))!.is_cover_upload = true;
    const out = await run({ spsImageIds: [sps(1), sps(2), sps(3)] });
    expect(out.body.share!.imageCount).toBe(1);
    expect(out.audit.matched).toBe(3);
    expect(db.tables.shares[0].image_ids).toEqual([img(1), img(2), img(3)]);
    // The thumbnail lands: the same link now counts it.
    db.tables.images.find((i) => i.id === img(2))!.thumbnail_generated = true;
    expect((await run({ spsImageIds: [sps(1), sps(2), sps(3)] })).body.share!.imageCount).toBe(2);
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
  ])("throws when %s %s fails", async (table, op) => {
    db.failNext = { op, table, error: boom };
    await expect(run()).rejects.toMatchObject(boom);
    expect(db.tables.shares).toEqual([]);
  });

  it("throws when reading the links minted from the share fails", async () => {
    await run();
    let shareReads = 0;
    const realFrom = db.from.bind(db);
    db.from = (table: string) => {
      // Reads of `shares` in a repeat call: the guest's share, the main gallery, then its children.
      if (table === "shares" && ++shareReads === 3) db.failNext = { op: "select", table: "shares", error: boom };
      return realFrom(table);
    };
    await expect(run()).rejects.toMatchObject(boom);
  });

  // The row being written holds the password hash and the download PIN, and
  // PostgREST's `details` for a rejected row IS the row.
  const leaky = {
    code: "23514",
    message: 'new row for relation "shares" violates check constraint "shares_share_type_check"',
    details: "Failing row contains (pbkdf2:310000:aabbcc:ddeeff, 4821, hunter2-gallery).",
    hint: "pbkdf2:310000:aabbcc:ddeeff",
  };
  const expectClean = (err: unknown) => {
    expect(err).toBeInstanceOf(BooksShareWriteError);
    const e = err as BooksShareWriteError;
    expect(e.code).toBe("23514");
    expect(e.message).toContain("violates check constraint");
    // Everything a logger or the error alarm could serialise from it.
    const all = [e.message, String(e), JSON.stringify(e), JSON.stringify(Object.entries(e)), String(e.cause ?? "")].join("\n");
    for (const secret of ["pbkdf2:310000", "4821", "hunter2-gallery", "Failing row"]) expect(all).not.toContain(secret);
    expect(Object.keys(e).sort()).toEqual(["code", "name"].sort());
  };

  it("reports only code and message when the insert fails", async () => {
    seed({ password: "hunter2-gallery", downloadPin: "4821", requirePinBulk: true });
    db.failNext = { op: "insert", table: "shares", error: leaky };
    expectClean(await run().catch((e) => e));
    expect(db.tables.shares).toEqual([]);
  });

  it("reports only code and message when the update fails", async () => {
    seed({ password: "hunter2-gallery", downloadPin: "4821", requirePinBulk: true });
    await run();
    db.failNext = { op: "update", table: "shares", error: leaky };
    expectClean(await run({ spsImageIds: [sps(3)] }).catch((e) => e));
  });

  it("reports only code and message when narrowing a child fails", async () => {
    await run();
    db.tables.shares.push({
      id: "c1", slug: "child-c1", event_id: EVT, share_type: "selection",
      image_ids: [img(1), img(3)], is_active: true, parent_share_id: db.tables.shares[0].id,
    });
    db.failNext = { op: "update", table: "shares", error: leaky };
    expectClean(await run().catch((e) => e));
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
