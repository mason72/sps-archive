import { NextResponse } from "next/server";
import { BOOKS_NO_STORE, requireBooksKey } from "@/lib/books-integration/auth";
import { BooksIntegrationError, booksPublicBaseUrl } from "@/lib/books-integration/guest-share";
import { parseEventSearchBody, searchStudioEvents } from "@/lib/books-integration/event-search";
import { createServiceClient } from "@/lib/supabase/server";
import { deadlineFetch } from "@/lib/net/deadline-fetch";
import { selfieSearchAvailable } from "@/lib/faces/selfie-availability";
import { reportSystemError } from "@/lib/monitoring/report";

/**
 * POST /api/integrations/books/event-search
 *
 * TDP Books asks which of the studio's events has a given name, so it can send
 * a guest that event's existing gallery link. Server to server: `X-Books-Key`
 * is the only gate (503 when this server has no key, 401 on a missing or wrong
 * one).
 *
 * Body: { query: string (trimmed, 2..200 chars), date?: "YYYY-MM-DD", loose?: boolean }
 * `loose: true` takes the date's week as a partial match when nothing matches exactly.
 * A bad body is a 400 `{ error, code: "invalid_body" }`. A query with no
 * significant word left once filler words are dropped ("photos", "the event")
 * is a 400 `{ error, code: "too_broad" }`.
 *
 * 200: { matches: [{ id, name, eventDate,
 *                    gallery: { url, passwordProtected, selfieSearch } | null }],
 *        total, loose }
 * `matches` is newest event first (no date last), at most 5; `total` is how
 * many events matched before that cut. `gallery` is the event's newest open
 * full share, or null; nothing is created. `loose` is true when no event
 * carried every word and the answer is the date window's best partial match.
 *
 * The rules live in `src/lib/books-integration/event-search.ts`. Never returns
 * or logs a password, and never logs the query or a link.
 */
export const runtime = "nodejs";
export const maxDuration = 30;

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: BOOKS_NO_STORE });

export async function POST(request: Request) {
  const refused = requireBooksKey(request);
  if (refused) return refused;

  const parsed = parseEventSearchBody(await request.json().catch(() => undefined));
  if (!parsed.ok) return json({ error: parsed.error, code: parsed.code }, 400);
  const input = parsed.value;
  // Shape only: the query is a guest's own words and stays out of every report.
  const detail = { words: input.tokens.length, hasDate: input.date !== null };

  try {
    // Service client (no session here); every call carries a deadline.
    const db = createServiceClient({
      global: { fetch: deadlineFetch(Number.POSITIVE_INFINITY, { perCallMs: 20_000 }) },
    });
    const { body, audit } = await searchStudioEvents(db, input, {
      // Throws (a reported 503) in a production build whose address is not production's.
      baseUrl: booksPublicBaseUrl(),
      selfieSearch: selfieSearchAvailable,
    });

    // Counts only: no query text, no event name, no link.
    console.info(
      `[books.event-search] total=${audit.total} returned=${audit.returned} galleries=${audit.withGallery} loose=${audit.loose}`
    );
    return json(body);
  } catch (err) {
    if (err instanceof BooksIntegrationError) {
      if (err.status >= 500) await reportSystemError("books.event-search", err, detail);
      return json({ error: err.message }, err.status);
    }
    await reportSystemError("books.event-search", err, detail);
    console.error("[books.event-search] failed");
    return json({ error: "Books integration request failed." }, 500);
  }
}
