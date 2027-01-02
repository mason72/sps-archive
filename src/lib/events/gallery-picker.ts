/**
 * The gallery list behind "Copy to… / Move to… another gallery".
 *
 * The picker used to load the newest 100 galleries once and filter them in the
 * browser, so on an account with more (about 1,470 on the studio account) an
 * older gallery could not be found by any search: it was never loaded. Search
 * now runs in the database, through the same `/api/events?q=` the archive's
 * own search box uses, and the list says when it is showing only part.
 */

/** How many galleries one request brings back. */
export const PICKER_PAGE = 50;

/** A search needs this many characters; shorter, the newest galleries are shown. */
export const PICKER_MIN_QUERY = 2;

export interface GalleryOption {
  id: string;
  name: string;
  /** Null when the count was unavailable — render nothing, never "0 images". */
  imageCount: number | null;
  coverThumbnailUrl: string | null;
  isWebsite: boolean;
}

/** The row shape `/api/events` answers with, as far as the picker reads it. */
export interface PickerEventRow {
  id: string;
  name: string;
  settings?: Record<string, unknown> | null;
  images?: Array<{ count: number }> | null;
  coverThumbnailUrl?: string | null;
}

export interface PickerResponse {
  events?: PickerEventRow[] | null;
  total?: number | null;
}

/**
 * What the search box holds, as the query the server is asked ("" = the
 * default list). The characters the route strips before searching go first:
 * a query made only of them ("((") would otherwise come back as the whole
 * unfiltered list, presented as search results.
 */
export function pickerSearchTerm(input: string): string {
  const q = input.replace(/[%,()]/g, " ").trim();
  return q.length >= PICKER_MIN_QUERY ? q : "";
}

/**
 * The line under the list. Something typed that is not yet a search says so,
 * because the list above it is then NOT an answer to what was typed.
 */
export function pickerNote(input: string, term: string, moreNote: string | null): string | null {
  if (input.trim() && !term) return "Type one more character to search every gallery.";
  return moreNote;
}

/** The request for one page of the picker. */
export function galleryPickerUrl(term: string): string {
  const params = new URLSearchParams({ limit: String(PICKER_PAGE) });
  if (term) params.set("q", term);
  return `/api/events?${params}`;
}

/**
 * The rows the picker may offer: never the gallery that is open, and never a
 * website or Work gallery as a MOVE target (site galleries link photos, they
 * do not own them; a copy into one is how site curation works).
 */
export function toGalleryOptions(
  data: PickerResponse,
  currentEventId: string,
  mode: "copy" | "move"
): GalleryOption[] {
  return (data.events ?? [])
    .filter((e) => e.id !== currentEventId)
    .map((e) => ({
      id: e.id,
      name: e.name,
      imageCount: e.images?.[0]?.count ?? null,
      coverThumbnailUrl: e.coverThumbnailUrl ?? null,
      isWebsite: e.settings?.website === true || e.settings?.work === true,
    }))
    .filter((e) => (mode === "move" ? !e.isWebsite : true));
}

/**
 * The line under the list when the server holds more matches than it sent, or
 * null when the list is complete. Judged on what the server sent, before the
 * picker's own exclusions, so it is exact.
 */
export function pickerMoreNote(data: PickerResponse, term: string): string | null {
  const sent = data.events?.length ?? 0;
  const total = data.total ?? sent;
  const more = total - sent;
  if (more <= 0) return null;
  const n = more.toLocaleString("en-US");
  return term
    ? `${n} more match. Keep typing to narrow it down.`
    : `First ${sent} shown. Type a name to search all ${total.toLocaleString("en-US")}.`;
}
