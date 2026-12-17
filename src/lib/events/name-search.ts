/**
 * Does a gallery's name answer what someone typed? One rule for every place
 * that finds a gallery by name: the archive search box (`/api/events?q=`) and
 * TDP Books' event search. It moved here from books-integration on 2026-12-17
 * after the archive search, which matched the typed text as one unbroken
 * phrase, found nothing for "AP Conference" while "AP Annual Conference 2026"
 * sat in the archive.
 *
 * `eventNameMatches` is the rule in JavaScript (Books filters names it has
 * read). `eventNameSearchFilters` is the SAME rule written as PostgREST
 * filters, so the archive can search in the database and page the answer.
 * `scripts/triage/archive-search-parity.ts` proves the two agree on every
 * real gallery name.
 */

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

// ── the same rule as database filters ─────────────────────────────────────

const WORD = /^[\p{L}\p{N}]+$/u;
/** A word starts here: the name's start, or after anything but a letter or digit. */
const START = "(^|[^[:alnum:]])";
/** A word ends here: the name's end, or before anything but a letter or digit. */
const END = "([^[:alnum:]]|$)";
/**
 * At most this many words go to the database. Each word is one regex per
 * column in the request URL; a pasted gallery name of 20 words would build a
 * URL the gateway refuses. Eight already pins any real gallery down.
 */
export const NAME_SEARCH_MAX_WORDS = 8;
/**
 * A typed word longer than this matches by its first this-many letters only:
 * one unbroken pasted string must not build a URL the gateway refuses. It can
 * only return MORE galleries, never fewer.
 */
export const NAME_SEARCH_MAX_WORD_LENGTH = 24;

/**
 * The tokenizer folds accents (NFKD, marks dropped: "Aprés" is "apres"); a
 * database filter cannot without an extension, so each plain letter of a token
 * also accepts the accented letters that FOLD TO IT, generated from the same
 * fold so the two sides cannot drift. Latin letters U+00C0 to U+024F only (the
 * rarer Latin Extended Additional block would triple the URL for letters no
 * gallery name uses; measured 2026-12-17: 13 of 1,490 names carry an accent,
 * all inside this range).
 */
const ACCENTED: Readonly<Record<string, string>> = (() => {
  const by = new Map<string, string[]>();
  for (let cp = 0xc0; cp <= 0x24f; cp++) {
    const ch = String.fromCodePoint(cp);
    if (ch.toLowerCase() !== ch) continue; // imatch is case-insensitive
    const base = ch.normalize("NFKD").replace(/\p{M}+/gu, "");
    if (/^[a-z]$/.test(base)) by.set(base, [...(by.get(base) ?? []), ch]);
  }
  return Object.fromEntries([...by].map(([b, list]) => [b, `[${b}${list.join("")}]`]));
})();


/**
 * ONE Postgres regular expression (run case-insensitively, `imatch`) that
 * matches a name exactly when some word of it satisfies
 * `eventTokenMatches(token, word)`:
 *
 *  - a number, or a word under three characters, must be a whole word
 *    ("AP" never matches inside "Japan" or "happy");
 *  - otherwise the name word STARTS with the token ("confer" finds
 *    "Conference"), or the token starts with the name word, which is at least
 *    three characters and not all digits ("headshots" finds "Headshot",
 *    "2025q4" does not find "2025"). Written as
 *    `START(?:token|prefix(?:x(?:y)?)?END)`, so each letter appears twice at
 *    most rather than once per prefix length.
 *
 * Word edges are spelled out rather than Postgres's `\m`/`\M`, because those
 * count `_` as part of a word: with them "2026" missed "PostmanSKO_2026",
 * which the tokenizer splits on the `_`. A token is only letters and digits,
 * so it carries no regex syntax; anything else returns null.
 */
export function eventWordPattern(token: string, opts: { accents?: boolean } = {}): string | null {
  if (!WORD.test(token)) return null;
  const fold = (t: string) =>
    opts.accents === false ? t : [...t].map((ch) => ACCENTED[ch] ?? ch).join("");
  if (DIGITS.test(token) || token.length < PREFIX_MIN) return `${START}${fold(token)}${END}`;
  if (token.length > NAME_SEARCH_MAX_WORD_LENGTH) return `${START}${fold(token.slice(0, NAME_SEARCH_MAX_WORD_LENGTH))}`;
  // The shortest prefix that may stand for a whole name word: three
  // characters, and never all digits (a digit word must equal the query).
  let base = PREFIX_MIN;
  while (base < token.length && DIGITS.test(token.slice(0, base))) base++;
  if (base >= token.length) return `${START}${fold(token)}`;
  let nested = "";
  for (let i = token.length - 2; i >= base; i--) nested = `(?:${fold(token[i])}${nested})?`;
  return `${START}(?:${fold(token)}|${fold(token.slice(0, base))}${nested}${END})`;
}

/** A plausible year typed as a word: the half-open range of its dates. */
function yearRange(token: string): { from: string; to: string } | null {
  if (!/^\d{4}$/.test(token)) return null;
  const y = Number(token);
  if (y < 1900 || y > 2200) return null;
  return { from: `${y}-01-01`, to: `${y + 1}-01-01` };
}

export interface NameSearchFilterOptions {
  /** Columns a word may match. Default: the name and the event type. */
  columns?: readonly string[];
  /** Let a year ("2025") also match an event DATED that year. Default true. */
  yearMatchesDate?: boolean;
}

/**
 * The archive search as PostgREST `or` filters: one per significant word (the
 * first `NAME_SEARCH_MAX_WORDS`), applied with one `.or()` call each, which
 * PostgREST ANDs together. So every word must match, in any order, with other
 * words in between: "AP Conference" finds "AP Annual Conference 2026". Null
 * when no significant word is left ("photos", "the"); the caller decides what
 * that means. Values are double-quoted, which PostgREST needs for the
 * pattern's parentheses and commas-free brackets.
 */
export function eventNameSearchFilters(query: string, opts: NameSearchFilterOptions = {}): string[] | null {
  const columns = opts.columns ?? ["name", "event_type"];
  // Past the cap, number words are kept first: a year is usually the word
  // that tells two galleries apart. Dropping words only ever widens the answer.
  const all = significantQueryTokens(query);
  const tokens =
    all.length <= NAME_SEARCH_MAX_WORDS
      ? all
      : [...all.filter((t) => DIGITS.test(t)), ...all.filter((t) => !DIGITS.test(t))].slice(0, NAME_SEARCH_MAX_WORDS);
  if (tokens.length === 0) return null;
  return tokens.map((token) => {
    // Event types are plain English words ("wedding", "headshot"), so only
    // the name pays for accent classes: they are most of the URL's bytes.
    const clauses = columns.flatMap((c) => {
      const p = eventWordPattern(token, { accents: c !== "event_type" });
      return p ? [`${c}.imatch."${p}"`] : [];
    });
    const year = opts.yearMatchesDate === false ? null : yearRange(token);
    if (year) clauses.push(`and(event_date.gte.${year.from},event_date.lt.${year.to})`);
    // A token is letters and digits, so p is never null in practice; an
    // empty group would match nothing rather than everything.
    return clauses.length ? clauses.join(",") : "id.is.null";
  });
}
