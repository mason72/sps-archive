/**
 * A guest's own photos, found by NAME, for TDP Books.
 *
 * SimplePhotoShare deletes an event, and its guest list with it, after its
 * retention period, so Books can no longer say which SPS photos are a guest's.
 * Pixeltrunk keeps every photo with its `images.original_filename`, and booth
 * photos are named after the guest: "First Last_YY-MM-DD_Client_NNN.jpg"
 * ("Mandi Goyn_26-08-05_Appfolio_322.jpg"). Books sends the guest's name and
 * the event (an SPS event id, or the event's name as the guest wrote it); this
 * finds the photos whose filename carries exactly that name and mints that
 * guest's share, the same share guest-share would make.
 *
 * Rules this file owns:
 *
 *  - CANDIDATE EVENTS ARE NARROW. An `spsEventId` names the studio's events
 *    pulled from that SPS event; an `eventId` names one studio event (a person
 *    approving the guess an `anywhere` answer listed); a `query` names the
 *    events event-search would match (`matchStudioEvents`, the same words and
 *    the same date window).
 *    More than 12 candidates is refused as `too_broad`, never searched.
 *  - OR THE WHOLE ARCHIVE, CHECKED AGAINST A CLUE (`anywhere`, 2026-12-17).
 *    Every studio photo whose filename carries the name is found first, and
 *    the events holding it are then held against what the guest said: an
 *    event within 7 days of their date, or one whose name carries a
 *    DISTINCTIVE word of their query (`distinctiveTokens`: a word naming at
 *    most ~2% of the studio's events, so "AP" counts and "conference" does
 *    not). The clues are scored over EVERY studio event (one point for the
 *    date's week, one for a distinctive word); only a holder at the top score
 *    can be chosen, and only when at most 12 studio events share that score
 *    (the narrow set `query` keeps). One chosen gets a share, several are
 *    `ambiguous`; a name found only below the top, or in too wide a scope, is
 *    `unconfirmed`, never sent. So her 2026 conference beats the 2025 one,
 *    and a "Sarah Kim" at a weaker match never stands in for her. At least one clue is
 *    required, and the name must be 2+ plain words with one of 3+ letters
 *    (the trigram index needs it; anything else is `too_broad`).
 *  - THE NAME MATCHES EXACTLY, LETTER FOR LETTER. The filename's name part is
 *    the text before its first "_". Both sides are cut into words (on
 *    whitespace and hyphens) and each word is folded (NFKD, accents and the
 *    letters NFKD leaves whole folded as the People index does, lower case,
 *    everything but letters and digits dropped). The words JOINED must be
 *    equal, so a booth that wrote "GwenFretenborough" or "ericakleeman" (a
 *    third of 2026's names, measured) still matches "Gwen Fretenborough".
 *    "Mandi Goyn" is not "Mandi", not "Mandi Goynes", not "Goyn Mandi".
 *  - THE DATABASE ONLY NARROWS; CODE DECIDES. The read carries a regex on the
 *    name's first word (`firstWordPattern`) that is a SUPERSET of the exact
 *    rule, whatever the filename's encoding (composed, a Mac export's
 *    decomposed accents, or no accents at all), whichever side carries the
 *    accent, and whether the booth kept the space. Only letters and digits of
 *    the name ever reach the pattern, each as a fixed character class, so the
 *    guest's text cannot change its shape. The `anywhere` read narrows with
 *    `ilike '%w1%w2%'` instead, which the filename trigram index answers in
 *    ~50 ms over 1.7M photos; it cannot see accents the guest did not type.
 *  - ONE EVENT OR NOTHING. A share is minted only when exactly one candidate
 *    holds the name. Two or more is `ambiguous`: Books asks the guest.
 *  - THE SHARE IS GUEST-SHARE'S SHARE (`upsertGuestSelectionShare`): one per
 *    (event, guestKey), the event's posture, no PIN, `link_disabled` and
 *    `sharing_expired` exactly as guest-share answers them.
 *  - EVERY CANDIDATE IS REPORTED, with its photo count and its open gallery,
 *    so Books can fall back to the event's own gallery.
 *  - A READ ERROR THROWS. It is never reported as "none".
 *  - The name, the query and the guest key never reach a log line.
 */
import { READ_PAGE_SIZE, readAllRows } from "@/lib/supabase/paged";
import { readSpsEventId } from "@/lib/sps-integration/event-link";
import { WEBSITE_EVENT_SLUG } from "@/lib/site/gallery";
import { foldName } from "@/lib/people/name-text";
import {
  GUEST_KEY,
  LABEL_MAX,
  eventSharing,
  findOpenGallery,
  isPast,
  loadStudioOwnerId,
  upsertGuestSelectionShare,
  type BooksDb,
  type GuestShareOptions,
  type GuestShareResponse,
} from "./guest-share";
import {
  dayNumber,
  distinctiveTokens,
  matchStudioEvents,
  matchedTokenCount,
  newestFirst,
  parseEventSearchBody,
  readStudioEvents,
  significantQueryTokens,
  withinWindow,
  EVENT_SEARCH_QUERY_MAX,
  type EventSearchInput,
} from "./event-search";

// ── names (pure) ───────────────────────────────────────────────────────────

/**
 * A name as comparable words: cut on whitespace and hyphens (any dash), each
 * word folded (NFKD, then `foldName`: accents off, ø ł ß æ œ þ to plain
 * letters, lower case) with everything but letters and digits dropped.
 * "José Núñez" and "jose nunez" are ["jose", "nunez"]; "Mary-Kate O'Neill"
 * is ["mary", "kate", "oneill"].
 */
export function guestNameWords(text: string): string[] {
  return foldName(text.normalize("NFKD"))
    .split(/[\s\p{Pd}]+/u)
    .map((w) => w.replace(/[^\p{L}\p{N}]+/gu, ""))
    .filter(Boolean);
}

/** The name part of a booth filename: the text before its first "_". */
export function filenameNamePart(filename: string): string {
  const cut = filename.indexOf("_");
  return cut === -1 ? filename : filename.slice(0, cut);
}

/**
 * Does this filename carry exactly this name? The letters must be equal with
 * the word breaks ignored: booths write "Gwen Fretenborough",
 * "GwenFretenborough" and "gwenfretenborough" for the same guest.
 */
export function filenameMatchesName(filename: string | null | undefined, nameWords: readonly string[]): boolean {
  if (!filename || nameWords.length === 0) return false;
  return guestNameWords(filenameNamePart(filename)).join("") === nameWords.join("");
}

// ── the narrowing pattern (pure) ───────────────────────────────────────────

/** Any one character outside printable ASCII: an accented letter, a mark, a curly apostrophe. */
const NON_ASCII = "[^ -~]";
/** What may sit between letters and is dropped by the fold: marks, apostrophes, word breaks. */
const BETWEEN = "[^A-Za-z0-9_]*";
/**
 * Nothing, but only right after a non-ASCII character: one character the fold
 * turns into SEVERAL letters (ß ss, æ ae, ﬁ fi, Ĳ ij, a Hangul syllable into
 * its jamo) has already stood for the first of them, and stands for the rest.
 */
const AFTER_NON_ASCII = "(?<=[^ -~])";

/** One folded letter or digit of the name, as the filename may spell it. */
function charUnit(c: string): string {
  const own = /^[a-z]$/.test(c) ? `[${c}${c.toUpperCase()}]` : /^[0-9]$/.test(c) ? c : null;
  return own
    ? `(?:${own}|${NON_ASCII}|${AFTER_NON_ASCII})`
    : `(?:${NON_ASCII}|${AFTER_NON_ASCII})`;
}

/**
 * A Postgres regex (`~`, case-sensitive, so both cases are spelled out) that
 * every filename whose first name word folds to `word` matches, and that most
 * other filenames do not. It is a NARROWING only: `filenameMatchesName`
 * decides. `word` is one element of `guestNameWords`, so it holds letters and
 * digits only, and each one becomes a fixed class:
 *
 *   - an ASCII letter or digit matches itself (either case), or any one
 *     non-ASCII character (the file carries an accent the request lacks), or
 *     nothing right after a non-ASCII character (that character folded into
 *     several letters: ß, æ, ﬁ, Ĳ, Hangul);
 *   - between letters, anything but ASCII letters, digits and "_" may sit
 *     (a decomposed accent, an apostrophe, a space or hyphen: a request
 *     typed "MaryKate" for a file named "Mary Kate");
 *   - nothing is required after the word: a booth that squashed the name
 *     ("GwenFretenborough", "ericakleeman") goes straight on into the next.
 *
 * Why that is a superset: in a filename that matches exactly, the folded
 * letters of its name part, joined, START with the first word's letters. Each
 * ASCII letter or digit there folds to itself, ASCII punctuation and word
 * breaks to nothing, and each non-ASCII character to zero or more letters.
 * Every one of those has a branch above. It lets more through than the old
 * word-ended pattern ("Mandingo Goyn" for "Mandi"): that is the price of
 * squashed names, and the read is one event's photos. Anchored at the start (after anything but
 * letters, digits and "_"), so a guest whose name appears later in someone
 * else's filename is not read.
 */
export function firstWordPattern(word: string): string {
  const units = [...word].map(charUnit);
  return `^${BETWEEN}${units.join(BETWEEN)}`;
}

// ── input ──────────────────────────────────────────────────────────────────

export const GUEST_FIND_NAME_MIN = 2;
export const GUEST_FIND_NAME_MAX = 120;
/** More candidate events than this is `too_broad`: a name is only unique inside a narrow set. */
export const GUEST_FIND_MAX_EVENTS = 12;
/** An `anywhere` read the trigram index narrows to more photos than this is `too_broad`. */
export const GUEST_FIND_MAX_NARROWED = 5000;

/**
 * The `anywhere` read's narrowing: `%w1%w2%`, case-insensitive (`ilike`), which
 * matches the name with or without its spaces and leaves the decision to
 * `filenameMatchesName`. The words hold [a-z0-9] only (`parseGuestFindBody`),
 * so no wildcard of the guest's reaches it.
 */
export function anywherePattern(nameWords: readonly string[]): string {
  return `%${nameWords.join("%")}%`;
}

const PLAIN_WORD = /^[a-z0-9]+$/;
/** The trigram index needs a word of 3+ letters, or the read scans every photo. */
const TRIGRAM = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GuestFindClues {
  /** The significant words of what the guest called the event (may be empty). */
  tokens: string[];
  /** "YYYY-MM-DD", or null. At least one of the two is given. */
  date: string | null;
}

export interface GuestFindInput {
  /** `guestNameWords` of the name. Never empty. */
  nameWords: string[];
  /** Exactly one of these four is set. */
  spsEventId: string | null;
  /** One studio event, by its Pixeltrunk id. */
  eventId: string | null;
  query: EventSearchInput | null;
  /** Every studio event, each held against these clues. */
  anywhere: GuestFindClues | null;
  guestKey: string;
  label: string | null;
}

export type ParsedGuestFind =
  | { ok: true; value: GuestFindInput }
  | { ok: false; error: string; code: "bad_request" | "too_broad" };

const bad = (error: string): ParsedGuestFind => ({ ok: false, error, code: "bad_request" });
const given = (v: unknown) => v !== undefined && v !== null;

/** Pure: the request body, or the reason it is refused (the route answers 400). */
export function parseGuestFindBody(raw: unknown): ParsedGuestFind {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return bad("Body must be a JSON object.");
  }
  const b = raw as Record<string, unknown>;

  const name = typeof b.name === "string" ? b.name.trim() : null;
  if (name === null || name.length < GUEST_FIND_NAME_MIN || name.length > GUEST_FIND_NAME_MAX) {
    return bad(`name must be a string of ${GUEST_FIND_NAME_MIN} to ${GUEST_FIND_NAME_MAX} characters.`);
  }
  const nameWords = guestNameWords(name);
  if (nameWords.length === 0) return bad("name holds no letters or digits.");

  if (given(b.anywhere) && b.anywhere !== true) return bad("anywhere must be true when sent.");
  const anywhereAsked = b.anywhere === true;
  // anywhere may carry a query, as a clue; it is never a scope of its own then.
  const scopes = [given(b.spsEventId), given(b.eventId), anywhereAsked || given(b.query)].filter(Boolean).length;
  if (scopes !== 1) {
    return bad("Send exactly one of spsEventId, eventId, query and anywhere (anywhere may carry a query as a clue).");
  }

  if (typeof b.guestKey !== "string" || !GUEST_KEY.test(b.guestKey)) {
    return bad("guestKey must be an opaque hash of 16 to 128 characters (never an email address).");
  }
  let label: string | null = null;
  if (given(b.label)) {
    if (typeof b.label !== "string" || b.label.length > LABEL_MAX) {
      return bad(`label must be a string of at most ${LABEL_MAX} characters.`);
    }
    label = b.label.trim() || null;
  }

  let spsEventId: string | null = null;
  let eventId: string | null = null;
  let query: EventSearchInput | null = null;
  let anywhere: GuestFindClues | null = null;
  if (given(b.eventId)) {
    if (typeof b.eventId !== "string" || !UUID.test(b.eventId)) return bad("eventId must be a uuid.");
    eventId = b.eventId.toLowerCase();
    if (given(b.date)) return bad("date only narrows a query or is a clue to anywhere; send none with eventId.");
  } else if (anywhereAsked) {
    if (nameWords.length < 2 || !nameWords.every((w) => PLAIN_WORD.test(w)) || !nameWords.some((w) => w.length >= TRIGRAM)) {
      return {
        ok: false,
        error: "anywhere needs a first and last name in plain letters, one of them 3 letters or more.",
        code: "too_broad",
      };
    }
    let tokens: string[] = [];
    if (given(b.query)) {
      if (typeof b.query !== "string" || b.query.trim().length > EVENT_SEARCH_QUERY_MAX) {
        return bad(`query must be a string of at most ${EVENT_SEARCH_QUERY_MAX} characters.`);
      }
      tokens = significantQueryTokens(b.query);
    }
    let date: string | null = null;
    if (given(b.date)) {
      if (typeof b.date !== "string" || b.date.length !== 10 || dayNumber(b.date) === null) {
        return bad("date must be a calendar date written YYYY-MM-DD.");
      }
      date = b.date;
    }
    if (tokens.length === 0 && date === null) {
      return { ok: false, error: "anywhere needs a clue: the event's name or the date.", code: "too_broad" };
    }
    anywhere = { tokens, date };
  } else if (given(b.spsEventId)) {
    if (typeof b.spsEventId !== "string" || !UUID.test(b.spsEventId)) return bad("spsEventId must be a uuid.");
    spsEventId = b.spsEventId.toLowerCase();
    // A date only narrows a query; with an event id it is checked, then unused.
    if (given(b.date) && (typeof b.date !== "string" || dayNumber(b.date) === null || b.date.length !== 10)) {
      return bad("date must be a calendar date written YYYY-MM-DD.");
    }
  } else {
    // The query is read exactly as event-search reads it.
    const parsed = parseEventSearchBody({ query: b.query, date: given(b.date) ? b.date : undefined });
    if (!parsed.ok) {
      return parsed.code === "too_broad"
        ? { ok: false, error: parsed.error, code: "too_broad" }
        : bad(parsed.error);
    }
    query = parsed.value;
  }

  return { ok: true, value: { nameWords, spsEventId, eventId, query, anywhere, guestKey: b.guestKey, label } };
}

// ── the work ───────────────────────────────────────────────────────────────

export type GuestFindStatus =
  | "ok"
  | "none"
  | "ambiguous"
  | "too_many_photos"
  | "sharing_expired"
  /** `anywhere`: the name is on photos, but at no event that agrees with the clues. */
  | "unconfirmed"
  /** The route answers 409 with `{status}` and nothing else. */
  | "link_disabled";

export interface GuestFindEvent {
  id: string;
  name: string;
  eventDate: string | null;
  spsEventId: string | null;
  /** Photos of this event whose filename carries the name (cover uploads never count). */
  photoCount: number;
  gallery: GuestShareResponse["gallery"];
  /** `anywhere` only: does this event agree with the guest's clues? */
  agrees?: boolean;
}

export interface GuestFindResponse {
  status: GuestFindStatus;
  events?: GuestFindEvent[];
  share?: GuestShareResponse["share"];
  /** The event `share` is from, whenever there is a share (anywhere may list several events). */
  sharedEventId?: string | null;
}

export type GuestFindOutcome =
  | { refused: { error: string; code: "too_broad" }; audit: { candidates: number } }
  | {
      refused?: undefined;
      body: GuestFindResponse;
      /** Ids and counts only, for the route's log line and the activity log. */
      audit: {
        ownerId: string;
        candidates: number;
        withPhotos: number;
        eventId: string | null;
        shareId: string | null;
        matched: number;
        created: boolean;
        updated: boolean;
      };
    };

interface CandidateRow {
  id: string;
  name: string | null;
  slug: string | null;
  event_date: string | null;
  settings?: unknown;
}

interface MatchedPhoto {
  id: string;
  filename: string;
  displayable: boolean;
}

/** The studio's events the request names, settings included, newest first (or: too broad). */
async function readCandidates(
  db: BooksDb,
  ownerId: string,
  input: GuestFindInput
): Promise<{ rows: CandidateRow[]; tooBroad: boolean }> {
  let rows: CandidateRow[];
  if (input.eventId) {
    // One event, the studio's own (never the website gallery, never another account's).
    const { data, error } = await db
      .from("events")
      .select("id, name, slug, event_date, settings")
      .eq("user_id", ownerId)
      .eq("id", input.eventId);
    if (error) throw error;
    rows = ((data ?? []) as CandidateRow[]).filter((e) => e.slug !== WEBSITE_EVENT_SLUG);
  } else if (input.spsEventId) {
    // Filtered on the key itself, every row read (paged), THEN filtered and
    // counted: a limit before the filter could drop a real candidate.
    const data = (await readAllRows(() =>
      db
        .from("events")
        .select("id, name, slug, event_date, settings")
        .eq("user_id", ownerId)
        .eq("settings->>spsEventId", input.spsEventId!)
    )) as CandidateRow[];
    rows = data.filter(
      (e) =>
        e.slug !== WEBSITE_EVENT_SLUG &&
        readSpsEventId((e.settings ?? {}) as Record<string, unknown>) === input.spsEventId
    );
    if (rows.length > GUEST_FIND_MAX_EVENTS) return { rows: [], tooBroad: true };
  } else {
    const { rows: named } = await matchStudioEvents(db, ownerId, input.query!);
    if (named.length > GUEST_FIND_MAX_EVENTS) return { rows: [], tooBroad: true };
    const settingsById = new Map<string, unknown>();
    if (named.length > 0) {
      // At most 12 ids: one short `in()`.
      const { data, error } = await db
        .from("events")
        .select("id, settings")
        .eq("user_id", ownerId)
        .in("id", named.map((e) => e.id));
      if (error) throw error;
      for (const row of data ?? []) settingsById.set(row.id, row.settings ?? {});
    }
    rows = named.map((e) => ({ ...e, settings: settingsById.get(e.id) ?? {} }));
  }
  return { rows: [...rows].sort(newestFirst), tooBroad: false };
}

/** Every photo of one event whose filename carries the name, in filename order. */
async function readNamedPhotos(db: BooksDb, eventId: string, nameWords: string[]): Promise<MatchedPhoto[]> {
  const pattern = firstWordPattern(nameWords[0]);
  const rows = (await readAllRows(() =>
    db
      .from("images")
      .select("id, original_filename, thumbnail_generated, is_cover_upload")
      .eq("event_id", eventId)
      .filter("original_filename", "match", pattern)
  )) as {
    id: string;
    original_filename: string | null;
    thumbnail_generated: boolean | null;
    is_cover_upload: boolean | null;
  }[];
  const seen = new Set<string>();
  const out: MatchedPhoto[] = [];
  for (const r of rows) {
    // A cover upload is the client's logo, never a guest's photo.
    if (r.is_cover_upload || seen.has(r.id)) continue;
    if (!filenameMatchesName(r.original_filename, nameWords)) continue;
    seen.add(r.id);
    out.push({ id: r.id, filename: r.original_filename!, displayable: r.thumbnail_generated === true });
  }
  return out.sort(boothOrder);
}

/** The booth's own order: "_321" before "_322" before "_1000". */
function boothOrder(a: MatchedPhoto, b: MatchedPhoto): number {
  return a.filename.localeCompare(b.filename, "en", { numeric: true }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

interface AnywhereRead {
  tooBroad: boolean;
  /** The events listed back: every holder, or only the agreeing ones when holders are many. */
  rows: CandidateRow[];
  photos: Map<string, MatchedPhoto[]>;
  /** Ids of the holders that agree with the clues. */
  agrees: Set<string>;
  /** Ids of the holders agreeing with the MOST clues: the date and a word beat either alone. */
  best: Set<string>;
}

/**
 * The name across the whole archive: the trigram-narrowed read, the exact
 * rule, the studio's events only, then each holder held against the clues.
 */
async function readAnywhere(db: BooksDb, ownerId: string, input: GuestFindInput): Promise<AnywhereRead> {
  const clues = input.anywhere!;
  const events = await readStudioEvents(db, ownerId);
  const byId = new Map(events.map((e) => [e.id, e]));
  const none: AnywhereRead = { tooBroad: true, rows: [], photos: new Map(), agrees: new Set(), best: new Set() };
  // Paged by hand so the read STOPS at the cap: a short common name must not
  // page through tens of thousands of rows first (lesson 199).
  type Narrowed = {
    id: string;
    event_id: string;
    original_filename: string | null;
    thumbnail_generated: boolean | null;
    is_cover_upload: boolean | null;
  };
  const narrowed: Narrowed[] = [];
  for (let page = 0; ; page++) {
    const from = page * READ_PAGE_SIZE;
    const { data, error } = await db
      .from("images")
      .select("id, event_id, original_filename, thumbnail_generated, is_cover_upload")
      .ilike("original_filename", anywherePattern(input.nameWords))
      .order("id", { ascending: true })
      .range(from, from + READ_PAGE_SIZE - 1);
    if (error) throw error;
    const got = (data ?? []) as Narrowed[];
    narrowed.push(...got);
    if (narrowed.length > GUEST_FIND_MAX_NARROWED) return none;
    if (got.length < READ_PAGE_SIZE) break;
  }

  const photos = new Map<string, MatchedPhoto[]>();
  const seen = new Set<string>();
  for (const r of narrowed) {
    // Another account's event, the website gallery, or a client's logo: never a guest's photo.
    if (r.is_cover_upload || seen.has(r.id) || !byId.has(r.event_id)) continue;
    if (!filenameMatchesName(r.original_filename, input.nameWords)) continue;
    seen.add(r.id);
    const list = photos.get(r.event_id) ?? [];
    list.push({ id: r.id, filename: r.original_filename!, displayable: r.thumbnail_generated === true });
    photos.set(r.event_id, list);
  }
  for (const list of photos.values()) list.sort(boothOrder);

  const holding = [...photos.keys()].map((id) => byId.get(id)!);
  const distinct = distinctiveTokens(clues.tokens, events.map((e) => e.name ?? ""));
  const wanted = dayNumber(clues.date);
  // One point for the date's week, one for a distinctive word, scored over
  // EVERY studio event: the clues pick the event, then we ask whether the name
  // is there. A holder that only matches a weaker clue than some other event
  // (her real event, where her files carry another spelling) is not hers.
  const scoreOf = (e: { name: string | null; event_date: string | null }) =>
    Number(wanted !== null && withinWindow(e.event_date, wanted)) +
    Number(distinct.length > 0 && matchedTokenCount(distinct, e.name ?? "") > 0);
  const top = Math.max(0, ...events.map(scoreOf));
  // The clues must name a narrow set, as `query` does: a name is only unique inside one.
  const scope = top > 0 ? events.filter((e) => scoreOf(e) === top).length : 0;
  const agrees = new Set(holding.filter((e) => scoreOf(e) > 0).map((e) => e.id));
  const best = new Set(
    top > 0 && scope <= GUEST_FIND_MAX_EVENTS ? holding.filter((e) => scoreOf(e) === top).map((e) => e.id) : []
  );
  const listed = holding.length > GUEST_FIND_MAX_EVENTS ? holding.filter((e) => agrees.has(e.id)) : holding;
  if (listed.length > GUEST_FIND_MAX_EVENTS) return none;

  const settingsById = new Map<string, unknown>();
  if (listed.length > 0) {
    // At most 12 ids: one short `in()`.
    const { data, error } = await db
      .from("events")
      .select("id, settings")
      .eq("user_id", ownerId)
      .in("id", listed.map((e) => e.id));
    if (error) throw error;
    for (const row of data ?? []) settingsById.set(row.id, row.settings ?? {});
  }
  const rows = listed.map((e) => ({ ...e, settings: settingsById.get(e.id) ?? {} })).sort(newestFirst);
  return { tooBroad: false, rows, photos, agrees, best };
}

export async function resolveGuestFind(
  db: BooksDb,
  input: GuestFindInput,
  opts: GuestShareOptions
): Promise<GuestFindOutcome> {
  const now = opts.now ?? new Date();
  const ownerId = await loadStudioOwnerId(db);

  // ── 1. the candidate events (and, anywhere, their photos already) ──
  const wide = input.anywhere ? await readAnywhere(db, ownerId, input) : null;
  const { rows: candidates, tooBroad } = wide ?? (await readCandidates(db, ownerId, input));
  if (tooBroad) {
    return {
      refused: {
        error: `More than ${GUEST_FIND_MAX_EVENTS} events match; name the event more exactly.`,
        code: "too_broad",
      },
      audit: { candidates: GUEST_FIND_MAX_EVENTS + 1 },
    };
  }
  const audit = {
    ownerId,
    candidates: candidates.length,
    withPhotos: 0,
    eventId: null as string | null,
    shareId: null as string | null,
    matched: 0,
    created: false,
    updated: false,
  };
  if (candidates.length === 0) return { body: { status: "none", events: [], share: null, sharedEventId: null }, audit };

  // ── 2. the name's photos in each, one event at a time ──
  const photos = wide?.photos ?? new Map<string, MatchedPhoto[]>();
  if (!wide) for (const e of candidates) photos.set(e.id, await readNamedPhotos(db, e.id, input.nameWords));
  const holding = candidates.filter((e) => (photos.get(e.id) ?? []).length > 0);
  audit.withPhotos = holding.length;
  // Anywhere, only the event agreeing with the most of the guest's clues can be theirs.
  const chosen = wide ? holding.filter((e) => wide.best.has(e.id)) : holding;

  // ── 3. every candidate's open gallery (never created), read once ──
  let galleries: Map<string, GuestShareResponse["gallery"]> | null = null;
  const readGalleries = async () => {
    if (galleries) return;
    const pairs = await Promise.all(
      candidates.map(async (e) => {
        const sharing = eventSharing(e.settings);
        // The owner closed sharing for this event: no link goes out, as in guest-share.
        const gallery = isPast(sharing.expiresAt, now)
          ? null
          : await findOpenGallery(db, e.id, sharing, opts, now);
        return [e.id, gallery] as const;
      })
    );
    galleries = new Map(pairs);
  };

  // ── 4. exactly one event holds the name (and agrees): that guest's share ──
  let status: GuestFindStatus =
    holding.length === 0 ? "none" : chosen.length === 0 ? "unconfirmed" : chosen.length > 1 ? "ambiguous" : "ok";
  let share: GuestShareResponse["share"] = null;
  if (chosen.length === 1) {
    const event = chosen[0];
    const mine = photos.get(event.id)!;
    audit.eventId = event.id;
    audit.matched = mine.length;
    const result = await upsertGuestSelectionShare(
      db,
      {
        eventId: event.id,
        sharing: eventSharing(event.settings),
        imageIds: mine.map((p) => p.id),
        shownCount: mine.filter((p) => p.displayable).length,
        guestKey: input.guestKey,
      },
      // Galleries are read before the share is written, as in guest-share.
      { slugSecret: opts.slugSecret, baseUrl: opts.baseUrl, now, beforeWrite: readGalleries }
    );
    audit.shareId = result.shareId;
    audit.created = result.created;
    audit.updated = result.updated;
    // Switched off or past its own expiry: nothing about any event goes back.
    if (result.status === "link_disabled") return { body: { status: "link_disabled" }, audit };
    // Not reachable (the event holds photos); never answered as a match.
    status = result.status === "no_photos_matched" ? "none" : result.status;
    share = result.status === "ok" ? result.share : null;
  }

  // ── 5. every candidate, with its photo count and gallery ──
  await readGalleries();
  const events = candidates.map(
    (e): GuestFindEvent => ({
      id: e.id,
      name: e.name ?? "",
      eventDate: e.event_date ?? null,
      spsEventId: readSpsEventId((e.settings ?? {}) as Record<string, unknown>),
      photoCount: (photos.get(e.id) ?? []).length,
      gallery: galleries!.get(e.id) ?? null,
      ...(wide ? { agrees: wide.agrees.has(e.id) } : {}),
    })
  );

  return { body: { status, events, share, sharedEventId: share ? audit.eventId : null }, audit };
}

