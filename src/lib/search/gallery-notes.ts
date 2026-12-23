import { NAME_SEARCH_MAX_WORDS, significantQueryTokens } from "@/lib/events/name-search";

/**
 * Archive search reads the gallery notes too (migration 114): the picture model
 * answers a described scene, the notes answer keywords ("overhead booth snow").
 */

/** Words that say "show me a picture", not what is in it. Dropped from the QUERY only. */
const FILLER: ReadonlySet<string> = new Set([
  "people", "person", "guest", "guests", "shot", "shots", "view", "image", "images", "sample", "samples",
  "example", "examples", "set", "setup", "style", "theme", "themed", "backdrop", "backdrops", "background",
]);

/**
 * The query as regular expressions, one per word, all of which must match. A
 * word matches where a note word STARTS with it ("winter" finds "winterfest",
 * and "chairlift" does not find "chair"); a number or a word of up to three
 * letters must be the whole word ("car" is not "Caroline"). Plurals and singulars find each other. The words hold
 * only letters and digits, so none can carry regex syntax. Null: nothing to look for.
 *
 * `wholeWords` is for a query that filenames match too, which may be a guest's
 * name: "Chris" must not bring up every Christmas party.
 */
export function noteWordPatterns(query: string, { wholeWords = false } = {}): string[] | null {
  const words = significantQueryTokens(query).filter((w) => !FILLER.has(w));
  // Past this it is a described scene, and no note holds every word of one.
  if (words.length === 0 || words.length > NAME_SEARCH_MAX_WORDS) return null;
  return words.map((w) => {
    if (/^\p{N}+$/u.test(w)) return ` ${w} `;
    if (wholeWords) return ` (${wordForms(w).join("|")})s? `;
    // A form of up to three letters ends in a space: the note's word ends there.
    return ` (${wordForms(w).map((f) => (f.length <= 3 ? `${f} ` : f)).join("|")})`;
  });
}

/**
 * The word with every singular or plural it could be. English does not say
 * which is right ("selfies" is selfie, "parties" is party), so it lists each
 * candidate; a wrong one is not a word any note holds.
 */
function wordForms(w: string): string[] {
  const forms = [w];
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) {
    forms.push(w.slice(0, -1));
    if (/(ch|sh|x|ss|zz)es$/.test(w)) forms.push(w.slice(0, -2));
    if (w.endsWith("ies")) forms.push(`${w.slice(0, -3)}y`);
  } else if (!w.endsWith("s") || w.endsWith("ss")) {
    if (w.length <= 3) forms.push(`${w}s`);
    if (/(ch|sh|x|ss|zz)$/.test(w)) forms.push(`${w}es`);
    if (/[^aeiou]y$/.test(w)) forms.push(`${w.slice(0, -1)}ies`);
  }
  return forms;
}

/**
 * Photos the notes found, then the picture matches, each photo once. By gallery
 * and filename, not id: a shoot uploaded twice holds two rows for one photo.
 */
export function withNoteMatches<T extends { event_id: string; original_filename: string }>(
  notes: T[],
  pictures: T[]
): T[] {
  const key = (r: T) => `${r.event_id}:${r.original_filename}`;
  const seen = new Set(notes.map(key));
  return [...notes, ...pictures.filter((r) => !seen.has(key(r)))];
}
