/**
 * "Which of the studio's events has this name?", for TDP Books.
 *
 * A guest writes to the studio asking for their photos and names an event
 * Books has no guest list for. Books sends the name here and gets back the
 * events it could be, each with the gallery link that is already open for it.
 *
 * Rules this file owns:
 *
 *  - OWNER-SCOPED. Only events of the studio account (`loadStudioOwnerId`, the
 *    rule guest-share uses) are read. The `tdp-website` gallery itself is never
 *    an answer.
 *  - EVERY EVENT IS READ, IN PAGES. The studio owns more events than PostgREST
 *    returns in one answer (1,000), so the read goes through `readAllRows`.
 *    An event past the cap must be as findable as the first one.
 *  - EVERY SIGNIFICANT WORD MUST MATCH. See `eventNameMatches`. A query with no
 *    significant word left ("photos", "the event") is refused as `too_broad`,
 *    never answered with every event.
 *  - UNLESS THE CALLER ASKS FOR THE DATE'S WEEK (2026-12-17, `loose: true`).
 *    When no event carries every word and the guest gave a date, the events
 *    within 7 days of it that carry the most DISTINCTIVE words
 *    (`distinctiveTokens`, at least one) are the answer, flagged `loose`.
 *    "AP Conference in Las Vegas, July 23" is "AP Annual Conference 2026"
 *    (July 22) on "AP"; "conference" alone never picks an event. Opt-in only:
 *    a caller that does not ask never gets a partial match (an older Books
 *    sends every match's gallery), and guest-find's `query` never uses it.
 *  - NOTHING IS CREATED. `gallery` is the event's newest open `full` share
 *    (`findOpenGallery`), or null. An event whose own sharing expiry has passed
 *    has no gallery to hand out, whatever shares it still holds.
 *  - A READ ERROR THROWS. It is never reported as "no events".
 *  - No password, hash or PIN is read into the answer.
 */
import { readAllRows } from "@/lib/supabase/paged";
import { DEFAULT_SHARING_SETTINGS, type SharingSettings } from "@/types/event-settings";
import { WEBSITE_EVENT_SLUG } from "@/lib/site/gallery";
import {
  findOpenGallery,
  isPast,
  loadStudioOwnerId,
  type BooksDb,
  type GuestShareOptions,
  type GuestShareResponse,
} from "./guest-share";

// ── matching (pure) ────────────────────────────────────────────────────────

/**
 * Words dropped from the QUERY only: they say "I want my photos", not which
 * event. Words that tell events apart (headshots, party, conference, wedding,
 * years) are deliberately not here.
 */
export const EVENT_SEARCH_FILLER: ReadonlySet<string> = new Set([
  "the", "a", "an", "of", "at", "for", "and", "in", "on", "my", "our", "to", "from", "with",
  "event", "events", "photo", "photos", "picture", "pictures", "pics", "gallery",
]);

const PREFIX_MIN = 3;
const DIGITS = /^\p{N}+$/u;

/**
 * Text to comparable words: accents folded, lower case, split on anything that
 * is not a letter or a digit. A possessive leaves no stray "s"
 * ("Eric's Headshots" is eric, headshots).
 */
export function tokenizeEventText(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/(\p{L})['’]s(?![\p{L}\p{N}])/gu, "$1")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** The query's words that say which event: its tokens minus the filler, each once. */
export function significantQueryTokens(query: string): string[] {
  return [...new Set(tokenizeEventText(query).filter((t) => !EVENT_SEARCH_FILLER.has(t)))];
}

/**
 * One query word against one word of an event name. Equal, or one is the start
 * of the other and the shorter has at least three characters ("aug" and
 * "august", "headshot" and "headshots"). A number must be equal: 2024 is not
 * 2025, and "20" is not "2024".
 */
export function eventTokenMatches(queryToken: string, nameToken: string): boolean {
  if (queryToken === nameToken) return true;
  if (DIGITS.test(queryToken) || DIGITS.test(nameToken)) return false;
  const [short, long] =
    queryToken.length <= nameToken.length ? [queryToken, nameToken] : [nameToken, queryToken];
  return short.length >= PREFIX_MIN && long.startsWith(short);
}

/**
 * Does an event with this name answer the query? Every significant query word
 * must match some word of the name. No significant word matches nothing: the
 * caller refuses that query before it gets here.
 */
export function eventNameMatches(queryTokens: readonly string[], eventName: string): boolean {
  if (queryTokens.length === 0) return false;
  const nameTokens = tokenizeEventText(eventName);
  return queryTokens.every((q) => nameTokens.some((n) => eventTokenMatches(q, n)));
}

// ── input ──────────────────────────────────────────────────────────────────

export const EVENT_SEARCH_QUERY_MIN = 2;
export const EVENT_SEARCH_QUERY_MAX = 200;
export const EVENT_SEARCH_MAX_MATCHES = 5;
/** A given date keeps the events within this many days of it, when there are any. */
export const EVENT_SEARCH_DATE_WINDOW_DAYS = 7;

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "YYYY-MM-DD" (or a timestamp that starts with one) as a UTC day number; null when it is not a real date. */
export function dayNumber(value: string | null | undefined): number | null {
  const m = DATE.exec((value ?? "").slice(0, 10));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return Math.round(t / DAY_MS);
}

export interface EventSearchInput {
  /** The significant words of the query. Never empty. */
  tokens: string[];
  /** "YYYY-MM-DD", or null when Books sent none. */
  date: string | null;
  /** The caller takes the date's week as a partial match when nothing matches exactly. */
  loose?: true;
}

export type ParsedEventSearch =
  | { ok: true; value: EventSearchInput }
  | { ok: false; error: string; code: "invalid_body" | "too_broad" };

/** Within the date window of `wanted` (a day number)? An event with no date never is. */
export function withinWindow(eventDate: string | null | undefined, wanted: number): boolean {
  const day = dayNumber(eventDate);
  return day !== null && Math.abs(day - wanted) <= EVENT_SEARCH_DATE_WINDOW_DAYS;
}

/** How many of the query's words this event name carries. */
export function matchedTokenCount(queryTokens: readonly string[], eventName: string): number {
  const nameTokens = tokenizeEventText(eventName);
  return queryTokens.filter((q) => nameTokens.some((n) => eventTokenMatches(q, n))).length;
}

/** A word naming at most this share of the studio's events says WHICH event. */
export const DISTINCTIVE_SHARE = 0.02;
/** ...and never fewer than this many, for a small archive. */
export const DISTINCTIVE_MIN = 3;

/**
 * The query words that point at few events: each matches the names of at most
 * 2% of `eventNames` (3 at least). Measured 2026-12-17 over 1,490 studio
 * events: "ap" names 2, "google" 14 and "vegas" 28, while "conference" names
 * 37, "summit" 55, "2026" 79 and "headshot" 364. A clue made only of the
 * second kind agrees with almost any event, so it is no clue.
 */
export function distinctiveTokens(queryTokens: readonly string[], eventNames: readonly string[]): string[] {
  const limit = Math.max(DISTINCTIVE_MIN, Math.floor(eventNames.length * DISTINCTIVE_SHARE));
  const named = eventNames.map(tokenizeEventText);
  return queryTokens.filter(
    (q) => named.filter((ws) => ws.some((n) => eventTokenMatches(q, n))).length <= limit
  );
}

/** Pure: the request body, or the reason it is refused (the route answers 400). */
export function parseEventSearchBody(raw: unknown): ParsedEventSearch {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Body must be a JSON object.", code: "invalid_body" };
  }
  const b = raw as Record<string, unknown>;
  const query = typeof b.query === "string" ? b.query.trim() : null;
  if (query === null || query.length < EVENT_SEARCH_QUERY_MIN || query.length > EVENT_SEARCH_QUERY_MAX) {
    return {
      ok: false,
      error: `query must be a string of ${EVENT_SEARCH_QUERY_MIN} to ${EVENT_SEARCH_QUERY_MAX} characters.`,
      code: "invalid_body",
    };
  }
  let date: string | null = null;
  if (b.date !== undefined) {
    if (typeof b.date !== "string" || !DATE.test(b.date) || dayNumber(b.date) === null) {
      return { ok: false, error: "date must be a calendar date written YYYY-MM-DD.", code: "invalid_body" };
    }
    date = b.date;
  }
  const tokens = significantQueryTokens(query);
  if (tokens.length === 0) {
    return {
      ok: false,
      error: "query names no event: nothing is left of it once filler words are dropped.",
      code: "too_broad",
    };
  }
  if (b.loose !== undefined && typeof b.loose !== "boolean") {
    return { ok: false, error: "loose must be true or false.", code: "invalid_body" };
  }
  return { ok: true, value: { tokens, date, ...(b.loose === true ? { loose: true as const } : {}) } };
}

// ── the work ───────────────────────────────────────────────────────────────

export interface EventSearchMatch {
  id: string;
  name: string;
  eventDate: string | null;
  gallery: NonNullable<GuestShareResponse["gallery"]> | null;
}

export interface EventSearchResponse {
  /** Newest event first (no date last), at most five. */
  matches: EventSearchMatch[];
  /** How many events matched before the cut to five. */
  total: number;
  /** No event carried every word: these are the date window's best partial matches. */
  loose: boolean;
}

export interface EventSearchOutcome {
  body: EventSearchResponse;
  /** Counts only, for the route's log line. */
  audit: { total: number; returned: number; withGallery: number; loose: boolean };
}

export type EventSearchOptions = Pick<GuestShareOptions, "baseUrl" | "selfieSearch" | "now">;

export interface EventRow {
  id: string;
  name: string | null;
  slug: string | null;
  event_date: string | null;
}

/** Newest first; an event with no date goes last. Name, then id, settle a tie. */
export function newestFirst(a: EventRow, b: EventRow): number {
  const [da, db] = [dayNumber(a.event_date), dayNumber(b.event_date)];
  if (da !== db) {
    if (da === null) return 1;
    if (db === null) return -1;
    return db - da;
  }
  return (a.name ?? "").localeCompare(b.name ?? "") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Every event of the studio account, in pages ordered on `id`, the website gallery left out. */
export async function readStudioEvents(db: BooksDb, ownerId: string): Promise<EventRow[]> {
  // Names only: `settings` is read later, for the few events that are returned.
  const events = (await readAllRows(() =>
    db.from("events").select("id, name, slug, event_date").eq("user_id", ownerId)
  )) as EventRow[];
  return events.filter((e) => e.slug !== WEBSITE_EVENT_SLUG);
}

/**
 * The studio events a query names, unsorted and uncut: steps 1 to 3 of the
 * search. Guest-find reads its candidate events through this too, so "the
 * event the guest named" means the same thing in both routes.
 */
export async function matchStudioEvents(
  db: BooksDb,
  ownerId: string,
  input: EventSearchInput
): Promise<{ rows: EventRow[]; loose: boolean }> {
  // ── 1. every event of the studio account ──
  const events = await readStudioEvents(db, ownerId);

  // ── 2. the events whose name answers the query ──
  let matched = events.filter((e) => eventNameMatches(input.tokens, e.name ?? ""));

  // ── 3. a date narrows the answer only when it leaves something ──
  const wanted = dayNumber(input.date);
  if (wanted !== null) {
    const near = matched.filter((e) => withinWindow(e.event_date, wanted));
    if (near.length > 0) matched = near;
  }
  if (matched.length > 0 || wanted === null || !input.loose) return { rows: matched, loose: false };

  // ── 4. asked for, and no event carries every word: the date's week, best distinctive match ──
  const distinct = distinctiveTokens(input.tokens, events.map((e) => e.name ?? ""));
  const scored = events
    .filter((e) => withinWindow(e.event_date, wanted))
    .map((e) => ({ e, n: matchedTokenCount(distinct, e.name ?? "") }))
    .filter((x) => x.n > 0);
  const best = Math.max(0, ...scored.map((x) => x.n));
  const rows = scored.filter((x) => x.n === best).map((x) => x.e);
  return { rows, loose: rows.length > 0 };
}

export async function searchStudioEvents(
  db: BooksDb,
  input: EventSearchInput,
  opts: EventSearchOptions
): Promise<EventSearchOutcome> {
  const now = opts.now ?? new Date();
  const ownerId = await loadStudioOwnerId(db);

  const { rows: matched, loose } = await matchStudioEvents(db, ownerId, input);
  const total = matched.length;
  const top = [...matched].sort(newestFirst).slice(0, EVENT_SEARCH_MAX_MATCHES);

  // ── 4. the open gallery of each returned event (never created here) ──
  const settingsById = new Map<string, Record<string, unknown>>();
  if (top.length > 0) {
    const { data, error } = await db
      .from("events")
      .select("id, settings")
      .eq("user_id", ownerId)
      .in("id", top.map((e) => e.id));
    if (error) throw error;
    for (const row of data ?? []) {
      settingsById.set(row.id, (row.settings ?? {}) as Record<string, unknown>);
    }
  }

  const matches = await Promise.all(
    top.map(async (e): Promise<EventSearchMatch> => {
      const sharing: SharingSettings = {
        ...DEFAULT_SHARING_SETTINGS,
        ...((settingsById.get(e.id) as { sharing?: Partial<SharingSettings> } | undefined)?.sharing ?? {}),
      };
      // The owner closed sharing for this event: no link goes out, as in guest-share.
      const gallery = isPast(sharing.expiresAt, now)
        ? null
        : ((await findOpenGallery(db, e.id, sharing, opts, now)) ?? null);
      return { id: e.id, name: e.name ?? "", eventDate: e.event_date ?? null, gallery };
    })
  );

  return {
    body: { matches, total, loose },
    audit: { total, returned: matches.length, withGallery: matches.filter((m) => m.gallery).length, loose },
  };
}
