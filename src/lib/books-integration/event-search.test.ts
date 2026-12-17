import { describe, it, expect, beforeEach, vi } from "vitest";
import { FakeBooksDb } from "./fake-db";
import type { BooksDb } from "./guest-share";
import {
  EVENT_SEARCH_FILLER,
  distinctiveTokens,
  eventNameMatches,
  eventTokenMatches,
  parseEventSearchBody,
  searchStudioEvents,
  significantQueryTokens,
  tokenizeEventText,
  type EventSearchOptions,
} from "./event-search";

// Names shaped like the studio's real ones.
const WORKDAY = "Workday // Aug 2025 Headshots";
const DOCUSIGN = "DOCUSIGN // MOMENTUM 2024";
const HILTON_25 = "Hilton 2025 All Suites & Focused Service Leadership Conference";
const HILTON_24 = "Hilton 2024 Americas Leadership & Commercial Conference";
const ERIC = "Eric's Headshots";
const WEDDING = "Samonte - Buenviaje Wedding";
const NSGC = "NSGC 2025 // MYRIAD";
const PURE = "Pure Storage // Headshots (June 2024)";
const NAMES = [WORKDAY, DOCUSIGN, HILTON_25, HILTON_24, ERIC, WEDDING, NSGC, PURE];

const matching = (query: string) => {
  const tokens = significantQueryTokens(query);
  return NAMES.filter((n) => eventNameMatches(tokens, n));
};

describe("tokenizeEventText", () => {
  it("lower-cases and splits on anything that is not a letter or a digit", () => {
    expect(tokenizeEventText(WORKDAY)).toEqual(["workday", "aug", "2025", "headshots"]);
    expect(tokenizeEventText(PURE)).toEqual(["pure", "storage", "headshots", "june", "2024"]);
    expect(tokenizeEventText(HILTON_25)).toEqual([
      "hilton", "2025", "all", "suites", "focused", "service", "leadership", "conference",
    ]);
    expect(tokenizeEventText("  //  --  ")).toEqual([]);
  });

  it("folds accents and compatibility forms", () => {
    expect(tokenizeEventText("Café Beyoncé Señor")).toEqual(["cafe", "beyonce", "senor"]);
    // Decomposed input (e + combining acute) reads the same as the composed letter.
    expect(tokenizeEventText("Café")).toEqual(["cafe"]);
    // Full-width digits and letters fold to their plain forms.
    expect(tokenizeEventText("ＡＣＭＥ ２０２５")).toEqual(["acme", "2025"]);
  });

  it("leaves no stray s from a possessive, straight or curly", () => {
    expect(tokenizeEventText(ERIC)).toEqual(["eric", "headshots"]);
    expect(tokenizeEventText("Eric’s Headshots")).toEqual(["eric", "headshots"]);
    expect(tokenizeEventText("ERIC'S party")).toEqual(["eric", "party"]);
    // Not a possessive: the s belongs to a longer word.
    expect(tokenizeEventText("rock'star")).toEqual(["rock", "star"]);
  });
});

describe("significantQueryTokens", () => {
  it("drops the filler words, and only those", () => {
    expect(significantQueryTokens("the Hilton leadership conference")).toEqual(["hilton", "leadership", "conference"]);
    expect(significantQueryTokens("workday headshots in August")).toEqual(["workday", "headshots", "august"]);
    expect(significantQueryTokens("my photos from the Samonte wedding gallery")).toEqual(["samonte", "wedding"]);
    for (const kept of ["headshots", "party", "conference", "wedding", "2024"]) {
      expect(EVENT_SEARCH_FILLER.has(kept), kept).toBe(false);
      expect(significantQueryTokens(kept)).toEqual([kept]);
    }
  });

  it("is empty when nothing but filler is left", () => {
    for (const q of ["photos", "the event", "My Pictures from the Event", "pics!!", "//", "a an of"]) {
      expect(significantQueryTokens(q), q).toEqual([]);
    }
  });

  it("keeps each word once", () => {
    expect(significantQueryTokens("hilton Hilton HILTON 2025")).toEqual(["hilton", "2025"]);
  });
});

describe("eventTokenMatches", () => {
  it("matches equal words and prefixes of three characters or more, either way round", () => {
    expect(eventTokenMatches("august", "aug")).toBe(true);
    expect(eventTokenMatches("aug", "august")).toBe(true);
    expect(eventTokenMatches("headshot", "headshots")).toBe(true);
    expect(eventTokenMatches("headshots", "headshot")).toBe(true);
    expect(eventTokenMatches("hilton", "hilton")).toBe(true);
  });

  it("does not match a prefix shorter than three characters, or a shared middle", () => {
    expect(eventTokenMatches("au", "august")).toBe(false);
    expect(eventTokenMatches("h", "hilton")).toBe(false);
    expect(eventTokenMatches("shots", "headshots")).toBe(false);
    expect(eventTokenMatches("hilt", "milton")).toBe(false);
    // Equal still matches, however short.
    expect(eventTokenMatches("q3", "q3")).toBe(true);
  });

  it("needs a number to be equal", () => {
    expect(eventTokenMatches("2024", "2024")).toBe(true);
    expect(eventTokenMatches("2024", "2025")).toBe(false);
    expect(eventTokenMatches("20", "2024")).toBe(false);
    expect(eventTokenMatches("202", "2024")).toBe(false);
    expect(eventTokenMatches("2024", "202")).toBe(false);
    // A number is not the start of a word either.
    expect(eventTokenMatches("2024", "2024summit")).toBe(false);
  });
});

describe("eventNameMatches: every significant word must match", () => {
  it("finds both Hilton conferences without a year, and one with it", () => {
    expect(matching("the Hilton leadership conference")).toEqual([HILTON_25, HILTON_24]);
    expect(matching("Hilton leadership conference 2025")).toEqual([HILTON_25]);
    expect(matching("Hilton leadership conference 2024")).toEqual([HILTON_24]);
    expect(matching("hilton americas")).toEqual([HILTON_24]);
  });

  it("matches a month written out against its short form", () => {
    expect(matching("workday headshots in August")).toEqual([WORKDAY]);
    expect(matching("Workday headshot")).toEqual([WORKDAY]);
  });

  it("matches many events on one common word", () => {
    expect(matching("headshots")).toEqual([WORKDAY, ERIC, PURE]);
    expect(matching("my headshot photos")).toEqual([WORKDAY, ERIC, PURE]);
  });

  it("matches across punctuation, case and possessives", () => {
    expect(matching("docusign momentum")).toEqual([DOCUSIGN]);
    expect(matching("Erics headshots")).toEqual([ERIC]);
    expect(matching("eric's headshots")).toEqual([ERIC]);
    expect(matching("samonte buenviaje wedding")).toEqual([WEDDING]);
    expect(matching("pure storage june 2024")).toEqual([PURE]);
    expect(matching("NSGC myriad")).toEqual([NSGC]);
  });

  it("is no match when any one word is missing from the name", () => {
    expect(matching("hilton wedding")).toEqual([]);
    expect(matching("workday headshots 2024")).toEqual([]);
    expect(matching("docusign momentum 2025")).toEqual([]);
    expect(matching("pure storage conference")).toEqual([]);
    expect(matching("salesforce")).toEqual([]);
  });

  it("matches nothing for an empty word list", () => {
    expect(eventNameMatches([], HILTON_25)).toBe(false);
  });
});

describe("parseEventSearchBody", () => {
  it("takes a query, trimmed, with an optional date", () => {
    expect(parseEventSearchBody({ query: "  the Hilton conference  " })).toEqual({
      ok: true,
      value: { tokens: ["hilton", "conference"], date: null },
    });
    expect(parseEventSearchBody({ query: "Hilton", date: "2025-03-04" })).toEqual({
      ok: true,
      value: { tokens: ["hilton"], date: "2025-03-04" },
    });
    expect(parseEventSearchBody({ query: "x".repeat(200) }).ok).toBe(true);
    expect(parseEventSearchBody({ query: "  ab  " }).ok).toBe(true);
  });

  it("refuses anything else as invalid_body", () => {
    const bad: unknown[] = [
      undefined,
      null,
      "hilton",
      ["hilton"],
      {},
      { query: 5 },
      { query: "" },
      { query: " a " },
      { query: "x".repeat(201) },
      { query: "hilton", date: "03/04/2025" },
      { query: "hilton", date: "2025-3-4" },
      { query: "hilton", date: "2025-02-30" },
      { query: "hilton", date: "2025-13-01" },
      { query: "hilton", date: "2025-03-04T00:00:00Z" },
      { query: "hilton", date: 20250304 },
      { query: "hilton", date: null },
      { query: "hilton", date: "" },
    ];
    for (const b of bad) {
      expect(parseEventSearchBody(b), JSON.stringify(b)).toMatchObject({ ok: false, code: "invalid_body" });
    }
  });

  it("refuses a query with no significant word as too_broad", () => {
    for (const query of ["photos", "the event", "my pictures", "!!", "of the"]) {
      expect(parseEventSearchBody({ query }), query).toMatchObject({ ok: false, code: "too_broad" });
    }
    // A bad date is reported before the query is weighed.
    expect(parseEventSearchBody({ query: "photos", date: "nope" })).toMatchObject({ code: "invalid_body" });
  });
});

// ── the search, against the fake database ──────────────────────────────────

const OWNER = "00000000-0000-4000-8000-00000000000a";
const STRANGER = "00000000-0000-4000-8000-00000000000b";
const BASE = "https://app.pixeltrunk.com";
const NOW = new Date("2026-12-07T12:00:00Z");
const evt = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let db: FakeBooksDb;
let selfie: ReturnType<typeof vi.fn<EventSearchOptions["selfieSearch"]>>;

const addEvent = (n: number, name: string, eventDate: string | null, over: Record<string, unknown> = {}) => {
  db.tables.events.push({
    id: evt(n),
    slug: `event-${n}`,
    user_id: OWNER,
    name,
    event_date: eventDate,
    settings: {},
    created_at: "2026-01-01T00:00:00Z",
    ...over,
  });
  return evt(n);
};
const addShare = (eventId: string, slug: string, over: Record<string, unknown> = {}) =>
  db.tables.shares.push({
    id: `share-${slug}`,
    event_id: eventId,
    slug,
    share_type: "full",
    image_ids: null,
    password_hash: null,
    expires_at: null,
    is_active: true,
    created_at: "2026-06-01T00:00:00Z",
    ...over,
  });
const search = (query: string, date?: string, loose?: boolean) => {
  const parsed = parseEventSearchBody({ query, ...(date === undefined ? {} : { date }), ...(loose ? { loose } : {}) });
  if (!parsed.ok) throw new Error(`test query refused: ${parsed.code}`);
  return searchStudioEvents(db as unknown as BooksDb, parsed.value, {
    baseUrl: BASE,
    selfieSearch: selfie,
    now: NOW,
  });
};
const names = (out: Awaited<ReturnType<typeof search>>) => out.body.matches.map((m) => m.name);

beforeEach(() => {
  db = new FakeBooksDb();
  selfie = vi.fn<EventSearchOptions["selfieSearch"]>(async () => true);
  db.tables.events.push({
    id: "web",
    slug: "tdp-website",
    user_id: OWNER,
    name: "TDP Website",
    event_date: null,
    settings: {},
    created_at: "2026-01-01T00:00:00Z",
  });
});

describe("searchStudioEvents: which events", () => {
  it("returns the studio's matching events with id, name and date", async () => {
    addEvent(1, HILTON_25, "2025-03-10");
    addEvent(2, HILTON_24, "2024-03-12");
    addEvent(3, WORKDAY, "2025-08-14");
    const out = await search("the Hilton leadership conference");
    expect(out.body).toEqual({
      matches: [
        { id: evt(1), name: HILTON_25, eventDate: "2025-03-10", gallery: null },
        { id: evt(2), name: HILTON_24, eventDate: "2024-03-12", gallery: null },
      ],
      total: 2,
      loose: false,
    });
    expect(out.audit).toEqual({ total: 2, returned: 2, withGallery: 0, loose: false });
    expect(names(await search("Hilton leadership conference 2025"))).toEqual([HILTON_25]);
    expect((await search("salesforce")).body).toEqual({ matches: [], total: 0, loose: false });
  });

  it("never returns another account's event, whatever its name", async () => {
    addEvent(1, HILTON_25, "2025-03-10");
    addEvent(2, "Hilton 2026 Leadership Conference", "2026-03-10", { user_id: STRANGER });
    addShare(evt(2), "strangers-gallery");
    const out = await search("hilton leadership conference");
    expect(out.body.total).toBe(1);
    expect(out.body.matches.map((m) => m.id)).toEqual([evt(1)]);
    expect(JSON.stringify(out.body)).not.toContain("strangers-gallery");
    // Only the stranger's event matches: the answer is empty, not theirs.
    expect((await search("hilton 2026")).body).toEqual({ matches: [], total: 0, loose: false });
  });

  it("never returns the website gallery itself", async () => {
    db.tables.events.find((e) => e.slug === "tdp-website")!.name = "Two Dudes Website Headshots";
    addShare("web", "site-gallery");
    addEvent(1, ERIC, "2025-05-01");
    const out = await search("headshots");
    expect(out.body.total).toBe(1);
    expect(names(out)).toEqual([ERIC]);
    expect((await search("two dudes website")).body).toEqual({ matches: [], total: 0, loose: false });
  });

  it("is a 503 error when there is no studio account", async () => {
    db.tables.events = [];
    await expect(search("hilton")).rejects.toMatchObject({ name: "BooksIntegrationError", status: 503 });
  });

  it("throws on a read error, never 'no events'", async () => {
    addEvent(1, HILTON_25, "2025-03-10");
    addShare(evt(1), "hilton-main");
    // The owner lookup, the paged events read, then the settings read are all `events` selects.
    db.failNext = { op: "select", table: "shares", error: { message: "upstream request timeout" } };
    await expect(search("hilton")).rejects.toMatchObject({ message: "upstream request timeout" });
    db.failNext = { op: "select", table: "events", error: { message: "statement timeout" } };
    await expect(search("hilton")).rejects.toMatchObject({ message: "statement timeout" });
  });
});

describe("searchStudioEvents: more events than one answer holds", () => {
  // The fake caps every select at 1,000 rows with no error, as PostgREST does.
  const seedMany = () => {
    // 1,479 events plus the website row: 1,480 for the owner.
    for (let n = 1; n <= 1479; n++) addEvent(n, `Client ${n} // Headshots`, "2024-01-15");
    // Ids sort as strings, so these two sit at rows 1,200 and 1,479 of the id order.
    Object.assign(db.tables.events.find((e) => e.id === evt(1200))!, { name: "Zebra Gala 2025", event_date: "2025-09-20" });
    Object.assign(db.tables.events.find((e) => e.id === evt(1479))!, { name: "Zebra Gala 2026", event_date: "2026-09-19" });
  };

  it("the fake really does cut an unpaged read at 1,000 rows (the control)", async () => {
    seedMany();
    const { data, error } = await db.from("events").select().eq("user_id", OWNER).order("id");
    expect(error).toBeNull();
    expect(data).toHaveLength(1000);
    expect(data.some((e: { name: string }) => e.name.startsWith("Zebra"))).toBe(false);
  });

  it("finds a match that sits past row 1,000", async () => {
    seedMany();
    const out = await search("zebra gala");
    expect(out.body.total).toBe(2);
    expect(out.body.matches.map((m) => m.id)).toEqual([evt(1479), evt(1200)]);
    // Owner lookup, two pages of events, then the settings of the two returned.
    expect(db.log.filter(([op, t]) => op === "select" && t === "events")).toHaveLength(4);
  });

  it("counts every match across the pages, and still returns five", async () => {
    seedMany();
    const out = await search("headshots");
    expect(out.body.total).toBe(1477);
    expect(out.body.matches).toHaveLength(5);
  });
});

describe("searchStudioEvents: order, the cut to five, and the date", () => {
  it("puts the newest event first and an event with no date last", async () => {
    addEvent(1, "Acme Party 2023", "2023-06-01");
    addEvent(2, "Acme Party (undated)", null);
    addEvent(3, "Acme Party 2025", "2025-06-01");
    addEvent(4, "Acme Party 2024", "2024-06-01");
    const out = await search("acme party");
    expect(names(out)).toEqual(["Acme Party 2025", "Acme Party 2024", "Acme Party 2023", "Acme Party (undated)"]);
    expect(out.body.matches[3].eventDate).toBeNull();
  });

  it("returns at most five, the newest, and says how many matched", async () => {
    for (let n = 1; n <= 8; n++) addEvent(n, `Acme Headshots Day ${n}`, `2025-01-${String(n).padStart(2, "0")}`);
    addEvent(9, "Acme Headshots (no date)", null);
    const out = await search("acme headshots");
    expect(out.body.total).toBe(9);
    expect(names(out)).toEqual([8, 7, 6, 5, 4].map((n) => `Acme Headshots Day ${n}`));
    expect(out.audit).toEqual({ total: 9, returned: 5, withGallery: 0, loose: false });
  });

  it("looks for a gallery only for the events it returns", async () => {
    for (let n = 1; n <= 8; n++) {
      const id = addEvent(n, `Acme Headshots Day ${n}`, `2025-01-${String(n).padStart(2, "0")}`);
      addShare(id, `acme-${n}`);
    }
    const out = await search("acme headshots");
    expect(out.body.matches.map((m) => m.gallery?.url)).toEqual(
      [8, 7, 6, 5, 4].map((n) => `${BASE}/gallery/acme-${n}`)
    );
    expect(db.log.filter(([op, t]) => op === "select" && t === "shares")).toHaveLength(5);
    expect(selfie).toHaveBeenCalledTimes(5);
  });

  it("keeps only the events within seven days of a given date, when there are any", async () => {
    addEvent(1, "Acme Summit Spring", "2025-03-10");
    addEvent(2, "Acme Summit Fall", "2025-10-02");
    addEvent(3, "Acme Summit (undated)", null);
    expect(names(await search("acme summit"))).toHaveLength(3);
    // Seven days before and after are inside; eight is outside.
    for (const d of ["2025-03-10", "2025-03-03", "2025-03-17"]) {
      const near = await search("acme summit", d);
      expect(names(near), d).toEqual(["Acme Summit Spring"]);
      expect(near.body.total, d).toBe(1);
    }
    // Across a month and a year boundary.
    addEvent(4, "Acme Summit New Year", "2026-01-02");
    expect(names(await search("acme summit", "2025-12-27"))).toEqual(["Acme Summit New Year"]);
  });

  it("ignores the date when no matching event is near it", async () => {
    addEvent(1, "Acme Summit Spring", "2025-03-10");
    addEvent(2, "Acme Summit Fall", "2025-10-02");
    addEvent(3, "Acme Summit (undated)", null);
    // A non-matching event on that very day does not count.
    addEvent(4, "Globex Retreat", "2025-06-15");
    for (const d of ["2025-03-18", "2025-03-02", "2025-06-15"]) {
      const out = await search("acme summit", d);
      expect(out.body.total, d).toBe(3);
      expect(names(out), d).toEqual(["Acme Summit Fall", "Acme Summit Spring", "Acme Summit (undated)"]);
    }
  });

  it("reads a timestamp event date by its day", async () => {
    addEvent(1, "Acme Summit Spring", "2025-03-10T00:00:00+00:00");
    addEvent(2, "Acme Summit Fall", "2025-10-02T00:00:00+00:00");
    expect(names(await search("acme summit", "2025-03-12"))).toEqual(["Acme Summit Spring"]);
  });
});

describe("searchStudioEvents: the gallery link", () => {
  it("is the event's newest active, unexpired full share", async () => {
    const id = addEvent(1, HILTON_25, "2025-03-10");
    addShare(id, "old-full", { created_at: "2026-01-01T00:00:00Z" });
    addShare(id, "newest-expired", { created_at: "2026-09-01T00:00:00Z", expires_at: "2026-12-01T00:00:00Z" });
    addShare(id, "newer-full", { created_at: "2026-08-01T00:00:00Z" });
    addShare(id, "newest-off", { created_at: "2026-10-01T00:00:00Z", is_active: false });
    addShare(id, "a-selection", { created_at: "2026-11-01T00:00:00Z", share_type: "selection" });
    addShare(evt(99), "someone-elses", { created_at: "2026-11-15T00:00:00Z" });
    const out = await search("hilton 2025");
    expect(out.body.matches[0].gallery).toEqual({
      url: `${BASE}/gallery/newer-full`,
      passwordProtected: false,
      selfieSearch: true,
    });
    expect(out.audit.withGallery).toBe(1);
    expect(db.writes("shares")).toEqual([]);
  });

  it("is null when the event has no full share, and none is made", async () => {
    const id = addEvent(1, HILTON_25, "2025-03-10");
    addShare(id, "a-selection", { share_type: "selection" });
    addShare(id, "switched-off", { is_active: false });
    const out = await search("hilton 2025");
    expect(out.body.matches).toEqual([{ id, name: HILTON_25, eventDate: "2025-03-10", gallery: null }]);
    expect(db.writes("shares")).toEqual([]);
    expect(db.tables.shares).toHaveLength(2);
    expect(selfie).not.toHaveBeenCalled();
  });

  it("is null when the only full share is past its expiry", async () => {
    const id = addEvent(1, HILTON_25, "2025-03-10");
    addShare(id, "expired-full", { expires_at: "2026-12-07T11:59:59Z" });
    expect((await search("hilton 2025")).body.matches[0].gallery).toBeNull();
    // Control: one second of life left, and it is handed out.
    db.tables.shares[0].expires_at = "2026-12-07T12:00:01Z";
    expect((await search("hilton 2025")).body.matches[0].gallery?.url).toBe(`${BASE}/gallery/expired-full`);
  });

  it("is null when the event's own sharing has expired, whatever shares it holds", async () => {
    const id = addEvent(1, HILTON_25, "2025-03-10", {
      settings: { sharing: { expiresAt: "2026-11-30T00:00:00Z" } },
    });
    addShare(id, "still-on");
    const out = await search("hilton 2025");
    expect(out.body.matches).toEqual([{ id, name: HILTON_25, eventDate: "2025-03-10", gallery: null }]);
    // Not even looked up.
    expect(db.log.filter(([, t]) => t === "shares")).toEqual([]);
    // Control: the same event with its expiry still ahead.
    db.tables.events.find((e) => e.id === id)!.settings = { sharing: { expiresAt: "2027-01-01T00:00:00Z" } };
    expect((await search("hilton 2025")).body.matches[0].gallery?.url).toBe(`${BASE}/gallery/still-on`);
  });

  it("says a protected gallery is protected, and returns no password or hash", async () => {
    const id = addEvent(1, HILTON_25, "2025-03-10", {
      settings: { sharing: { password: "hunter2-gallery", downloadPin: "4821" } },
    });
    addShare(id, "locked", { password_hash: "pbkdf2:310000:aabbcc:ddeeff", download_pin: "4821" });
    const open = addEvent(2, HILTON_24, "2024-03-12");
    addShare(open, "open");
    const out = await search("hilton leadership");
    expect(out.body.matches.map((m) => m.gallery)).toEqual([
      { url: `${BASE}/gallery/locked`, passwordProtected: true, selfieSearch: true },
      { url: `${BASE}/gallery/open`, passwordProtected: false, selfieSearch: true },
    ]);
    const wire = JSON.stringify(out);
    for (const secret of ["hunter2-gallery", "pbkdf2", "aabbcc", "4821"]) expect(wire).not.toContain(secret);
  });

  it("asks the selfie check with the event's own sharing settings", async () => {
    const id = addEvent(1, HILTON_25, "2025-03-10", { settings: { sharing: { selfieSearch: false } } });
    addShare(id, "main");
    selfie.mockImplementation(async (_db, _eventId, sharing) => sharing?.selfieSearch !== false);
    const out = await search("hilton 2025");
    expect(out.body.matches[0].gallery).toMatchObject({ selfieSearch: false });
    expect(selfie).toHaveBeenCalledWith(db, id, expect.objectContaining({ selfieSearch: false }));
  });
});

describe("searchStudioEvents: the date's week when no event carries every word (2026-12-17)", () => {
  it("finds 'AP Conference in Las Vegas, July 23' as AP Annual Conference 2026, flagged loose", async () => {
    addEvent(1, "AP Annual Conference 2026", "2026-07-22");
    addEvent(2, "Globex Conference", "2026-07-20"); // same week, only the common word
    addEvent(3, "College Board // AP Annual Conference", "2025-07-16"); // more words, wrong year
    for (let n = 10; n < 14; n++) addEvent(n, `Client ${n} Conference`, "2024-01-01"); // "conference" is common
    const out = await search("AP Conference in Las Vegas", "2026-07-23", true);
    expect(names(out)).toEqual(["AP Annual Conference 2026"]);
    expect(out.body.loose).toBe(true);
    expect(out.audit.loose).toBe(true);
  });

  it("is opt-in: a caller that does not ask never gets a partial match", async () => {
    addEvent(1, "AP Annual Conference 2026", "2026-07-22");
    expect((await search("AP Conference in Las Vegas", "2026-07-23")).body).toEqual({ matches: [], total: 0, loose: false });
  });

  it("a common word alone never picks an event in that week", async () => {
    addEvent(1, "Globex Conference", "2026-07-20");
    for (let n = 10; n < 14; n++) addEvent(n, `Client ${n} Conference`, "2024-01-01");
    expect((await search("Salesforce Conference", "2026-07-23", true)).body).toEqual({ matches: [], total: 0, loose: false });
  });

  it("needs a date: with none, a partial match is still no match", async () => {
    addEvent(1, "AP Annual Conference 2026", "2026-07-22");
    expect((await search("AP Conference in Las Vegas", undefined, true)).body).toEqual({ matches: [], total: 0, loose: false });
  });

  it("keeps every event tied for the most words, so the caller sees the doubt", async () => {
    addEvent(1, "AP Annual Conference 2026", "2026-07-22");
    addEvent(2, "AP Regional Conference", "2026-07-25");
    const out = await search("AP Conference in Las Vegas", "2026-07-23", true);
    expect(out.body.total).toBe(2);
    expect(out.body.loose).toBe(true);
  });

  it("never loosens a query that matched exactly", async () => {
    addEvent(1, "Acme Summit", "2025-03-10");
    addEvent(2, "Acme Gala", "2025-03-11");
    const out = await search("acme summit", "2025-03-11", true);
    expect(names(out)).toEqual(["Acme Summit"]);
    expect(out.body.loose).toBe(false);
  });

  it("refuses a loose flag that is not a boolean", () => {
    expect(parseEventSearchBody({ query: "acme", loose: "yes" })).toMatchObject({ ok: false, code: "invalid_body" });
  });
});

describe("distinctiveTokens", () => {
  it("keeps the words that name at most 2% of events (3 at least)", () => {
    const events = [
      ...Array.from({ length: 200 }, (_, i) => `Client ${i} Conference`),
      "AP Annual Conference 2026",
      "Google Cloud Next",
      "Google I/O",
    ];
    // 2% of 203 is 4: "conference" names 201, "ap" 1, "google" 2.
    expect(distinctiveTokens(["ap", "conference", "google"], events)).toEqual(["ap", "google"]);
    // A small archive: never fewer than 3.
    expect(distinctiveTokens(["acme"], ["Acme A", "Acme B", "Acme C"])).toEqual(["acme"]);
    expect(distinctiveTokens(["acme"], ["Acme A", "Acme B", "Acme C", "Acme D"])).toEqual([]);
  });
});
