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
 *    pulled from that SPS event; a `query` names the events event-search would
 *    match (`matchStudioEvents`, the same words and the same date window).
 *    More than 12 candidates is refused as `too_broad`, never searched.
 *  - THE NAME MATCHES EXACTLY, WORD FOR WORD. The filename's name part is the
 *    text before its first "_". Both sides are cut into words (on whitespace
 *    and hyphens) and each word is folded (NFKD, accents and the letters NFKD
 *    leaves whole folded as the People index does, lower case, everything but
 *    letters and digits dropped). The word lists must be EQUAL: "Mandi Goyn"
 *    is not "Mandi", not "Mandi Goynes", not "Goyn Mandi".
 *  - THE DATABASE ONLY NARROWS; CODE DECIDES. The read carries a regex on the
 *    name's first word (`firstWordPattern`) that is a SUPERSET of the exact
 *    rule, whatever the filename's encoding (composed, a Mac export's
 *    decomposed accents, or no accents at all) and whichever side carries the
 *    accent. Only letters and digits of the name ever reach the pattern, each
 *    as a fixed character class, so the guest's text cannot change its shape.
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
import { readAllRows } from "@/lib/supabase/paged";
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
  matchStudioEvents,
  newestFirst,
  parseEventSearchBody,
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

const sameWords = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((w, i) => w === b[i]);

/** Does this filename carry exactly this name? */
export function filenameMatchesName(filename: string | null | undefined, nameWords: readonly string[]): boolean {
  if (!filename || nameWords.length === 0) return false;
  return sameWords(guestNameWords(filenameNamePart(filename)), nameWords);
}

// ── the narrowing pattern (pure) ───────────────────────────────────────────

/** Any one character outside printable ASCII: an accented letter, a mark, a curly apostrophe. */
const NON_ASCII = "[^ -~]";
/** What may sit inside a word and is dropped by the fold: marks, apostrophes, dots. */
const JOINERS = "[^A-Za-z0-9_ -]*";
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
 *   - between and after letters, anything but ASCII letters, digits, "_",
 *     space and hyphen may sit (a decomposed accent, an apostrophe);
 *   - the word ends at a space, "_", a hyphen, a non-ASCII character (a
 *     no-break space) or the end of the text.
 *
 * Why that is a superset: in a filename that matches exactly, each ASCII
 * letter or digit of the first word folds to itself, ASCII punctuation to
 * nothing, and each non-ASCII character to zero or more letters. Every one of
 * those has a branch above. Anchored at the start (after anything but
 * letters, digits and "_"), so a guest whose name appears later in someone
 * else's filename is not read.
 */
export function firstWordPattern(word: string): string {
  const units = [...word].map(charUnit);
  return `^[^A-Za-z0-9_]*${units.join(JOINERS)}${JOINERS}(?:[ _-]|${NON_ASCII}|$)`;
}

// ── input ──────────────────────────────────────────────────────────────────

export const GUEST_FIND_NAME_MIN = 2;
export const GUEST_FIND_NAME_MAX = 120;
/** More candidate events than this is `too_broad`: a name is only unique inside a narrow set. */
export const GUEST_FIND_MAX_EVENTS = 12;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GuestFindInput {
  /** `guestNameWords` of the name. Never empty. */
  nameWords: string[];
  /** Exactly one of these two is set. */
  spsEventId: string | null;
  query: EventSearchInput | null;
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

  if (given(b.spsEventId) === given(b.query)) {
    return bad("Send exactly one of spsEventId and query.");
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
  let query: EventSearchInput | null = null;
  if (given(b.spsEventId)) {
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

  return { ok: true, value: { nameWords, spsEventId, query, guestKey: b.guestKey, label } };
}

// ── the work ───────────────────────────────────────────────────────────────

export type GuestFindStatus =
  | "ok"
  | "none"
  | "ambiguous"
  | "too_many_photos"
  | "sharing_expired"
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
}

export interface GuestFindResponse {
  status: GuestFindStatus;
  events?: GuestFindEvent[];
  share?: GuestShareResponse["share"];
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
  if (input.spsEventId) {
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
    const named = await matchStudioEvents(db, ownerId, input.query!);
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
  // The booth's own order: "_321" before "_322" before "_1000".
  return out.sort(
    (a, b) =>
      a.filename.localeCompare(b.filename, "en", { numeric: true }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export async function resolveGuestFind(
  db: BooksDb,
  input: GuestFindInput,
  opts: GuestShareOptions
): Promise<GuestFindOutcome> {
  const now = opts.now ?? new Date();
  const ownerId = await loadStudioOwnerId(db);

  // ── 1. the candidate events ──
  const { rows: candidates, tooBroad } = await readCandidates(db, ownerId, input);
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
  if (candidates.length === 0) return { body: { status: "none", events: [], share: null }, audit };

  // ── 2. the name's photos in each, one event at a time ──
  const photos = new Map<string, MatchedPhoto[]>();
  for (const e of candidates) photos.set(e.id, await readNamedPhotos(db, e.id, input.nameWords));
  const holding = candidates.filter((e) => (photos.get(e.id) ?? []).length > 0);
  audit.withPhotos = holding.length;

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

  // ── 4. exactly one event holds the name: that guest's share ──
  let status: GuestFindStatus = holding.length === 0 ? "none" : holding.length > 1 ? "ambiguous" : "ok";
  let share: GuestShareResponse["share"] = null;
  if (holding.length === 1) {
    const event = holding[0];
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
    })
  );

  return { body: { status, events, share }, audit };
}

