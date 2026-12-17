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
const START = "(^|[^[:alpha:][:digit:]])";
/** A word ends here: the name's end, or before anything but a letter or digit. */
const END = "([^[:alpha:][:digit:]]|$)";
/**
 * The tokenizer folds accents ("Aprés" is "apres"); a database filter cannot
 * without an extension, so each plain letter of a token also accepts its
 * accented forms. Measured on 2026-12-17: 13 of 1,490 gallery names carry one.
 */
const ACCENTED: Readonly<Record<string, string>> = {
  a: "[aàáâãäåāăą]",
  c: "[cçćč]",
  e: "[eèéêëēėęě]",
  i: "[iìíîïīį]",
  n: "[nñńň]",
  o: "[oòóôõöøō]",
  u: "[uùúûüūůű]",
  y: "[yýÿ]",
  s: "[sśšş]",
  z: "[zźżž]",
};

/**
 * Postgres regular expressions (run case-insensitively, `imatch`) that between
 * them match a name word `w` exactly when `eventTokenMatches(token, w)`:
 *
 *  - a number, or a word under three characters, must be a whole word
 *    ("AP" never matches inside "Japan" or "happy");
 *  - otherwise a name word that STARTS with the token ("confer" finds
 *    "Conference"), or a name word that the token starts with, three
 *    characters or more ("headshots" finds "Headshot").
 *
 * Word edges are written out as "not a letter or digit" rather than
 * Postgres's `\m`/`\M`, because those count `_` as part of a word: with them
 * "2026" missed "PostmanSKO_2026", which the tokenizer splits on the `_`.
 * A token is only letters and digits, so it carries no regex syntax; anything
 * else returns no pattern at all.
 */
export function eventWordPatterns(token: string): string[] {
  if (!WORD.test(token)) return [];
  const fold = (t: string) => [...t].map((ch) => ACCENTED[ch] ?? ch).join("");
  if (DIGITS.test(token) || token.length < PREFIX_MIN) return [`${START}${fold(token)}${END}`];
  const out = [`${START}${fold(token)}`];
  for (let n = PREFIX_MIN; n < token.length; n++) out.push(`${START}${fold(token.slice(0, n))}${END}`);
  return out;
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
 * The archive search as PostgREST `or` filters: one per significant word,
 * applied with one `.or()` call each, which PostgREST ANDs together. So every
 * word must match, in any order, with other words in between: "AP Conference"
 * finds "AP Annual Conference 2026". Null when no significant word is left
 * ("photos", "the"); the caller decides what that means.
 *
 * Values are double-quoted so PostgREST reads the backslashes literally;
 * inside quotes PostgREST takes `\\` as one backslash.
 */
export function eventNameSearchFilters(query: string, opts: NameSearchFilterOptions = {}): string[] | null {
  const columns = opts.columns ?? ["name", "event_type"];
  const tokens = significantQueryTokens(query);
  if (tokens.length === 0) return null;
  return tokens.map((token) => {
    const clauses = eventWordPatterns(token).flatMap((p) =>
      columns.map((c) => `${c}.imatch."${p.replace(/\\/g, "\\\\")}"`)
    );
    const year = opts.yearMatchesDate === false ? null : yearRange(token);
    if (year) clauses.push(`and(event_date.gte.${year.from},event_date.lt.${year.to})`);
    return clauses.join(",");
  });
}
