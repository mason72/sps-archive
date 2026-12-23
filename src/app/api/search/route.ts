import { after, NextRequest, NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth/helpers";
import { embedTexts } from "@/lib/ai-index/embed-text";

// A cold Modal start is ~16s measured; without this, default function limits
// could kill a cold-start search before the embed client's own 45s abort.
export const maxDuration = 60;
import { getPresignedDownloadUrl, getThumbnailKey } from "@/lib/r2/client";
import { createServiceClient } from "@/lib/supabase/server";
import { readAllRows } from "@/lib/supabase/paged";
import { applyFaceCountRule, faceCountRule } from "@/lib/ai-index/face-count-query";
import { coverUploadIdsAmong } from "@/lib/sections/gallery-members";
import { eventFacts } from "@/lib/picks/resolve";
import { noteWordPatterns, withNoteMatches } from "@/lib/search/gallery-notes";

type SupabaseDB = ReturnType<typeof createServiceClient>;

/**
 * GET /api/search?q=<query>&eventId=<optional>&type=<auto|semantic|filename|notes|faces|person>
 *
 * Unified search across the archive.
 *
 * Search types:
 *   - semantic: SigLIP-2 embeddings, visually/conceptually matching images
 *     e.g., "first dance", "people laughing", "food"
 *   - filename: Direct filename/parsed name search
 *     e.g., "Smith", "IMG_4532"
 *   - notes: Photos from galleries whose written note holds every word typed.
 *     The page asks for it when a filename answer says `galleriesMatch`
 *   - person: Face similarity search (requires selfie upload via POST)
 *   - auto: Tries filename first, falls back to semantic
 */
/** Ceiling on matches so a caller can't request the whole archive (the notes add up to 32). */
const MAX_SEARCH_LIMIT = 200;

export async function GET(request: NextRequest) {
  // getAuthUser hands back the SERVICE client (bypasses RLS). Search reads the
  // images table and hands out presigned ORIGINAL URLs, so it MUST be scoped to
  // the caller's own events — otherwise it's a cross-tenant exfil endpoint
  // (the exact IDOR class as lessons #2/#14). Scope = the user's owned events.
  const { user, supabase, error: authError } = await getAuthUser();
  if (authError) return authError;

  const { searchParams } = new URL(request.url);
  const query = searchParams.get("q");
  const requestedEventId = searchParams.get("eventId") || undefined;
  const searchType = searchParams.get("type") || "auto";
  const limit = Math.min(
    Math.max(parseInt(searchParams.get("limit") || "50", 10) || 50, 1),
    MAX_SEARCH_LIMIT
  );

  if (!query) {
    return NextResponse.json({ error: "q parameter is required" }, { status: 400 });
  }

  try {
    // Resolve the caller's owned events. If a specific eventId was requested,
    // it must be one of them; otherwise search spans all the user's events.
    // Paged (readAllRows): a bare select caps at 1,000 rows, which past 1,000
    // events made the newest galleries unsearchable and answered an in-event
    // search of one of them with nothing (2026-10-23).
    let scopeEventIds: string[];
    if (requestedEventId) {
      const { data: owned, error: ownedErr } = await supabase
        .from("events")
        .select("id")
        .eq("id", requestedEventId)
        .eq("user_id", user!.id)
        .maybeSingle();
      if (ownedErr) throw ownedErr;
      if (!owned) {
        // Not the caller's event — reveal nothing (don't 404-oracle either).
        return NextResponse.json({ type: searchType, results: [], count: 0 });
      }
      scopeEventIds = [requestedEventId];
    } else {
      const ownedEvents = await readAllRows(() =>
        supabase.from("events").select("id").eq("user_id", user!.id)
      );
      scopeEventIds = ownedEvents.map((e) => e.id);
    }
    if (scopeEventIds.length === 0) {
      return NextResponse.json({ type: searchType, results: [], count: 0 });
    }

    // Structural search: "group", "two people", "crowd" are face COUNTS the
    // detector already knows, not visual concepts for the model to guess at
    // (it found 14 of 36 group shots for "group"; see face-count-query.ts).
    // Explicit type only — the Smart section modal unions it with the others.
    if (searchType === "faces") {
      const rule = faceCountRule(query);
      if (!rule) return NextResponse.json({ type: "faces", results: [], count: 0 });
      const results = await galleryOnly(
        supabase,
        await searchByFaceCount(supabase, rule, scopeEventIds, limit)
      );
      return NextResponse.json({ type: "faces", results, count: results.length, rule: rule.label });
    }

    if (searchType === "filename" || searchType === "auto") {
      // Try filename search first. In auto mode a failed filename lookup is
      // reported and treated as "no filename hits", so the semantic search
      // still runs: a description ("people laughing") matches no filename,
      // which is the slowest case (a full scan, ~4 s at 1.68 M photos) and
      // the first to reach the statement timeout as the archive grows.
      let filenameResults: Awaited<ReturnType<typeof searchByFilename>> = [];
      // Asked alongside, so a guest's name is as quick to look up as ever.
      const notes =
        searchType === "auto" && !requestedEventId && canSearchPictures(query)
          ? galleryNotesFit(supabase, user!.id, query)
          : null;
      try {
        filenameResults = await galleryOnly(
          supabase,
          await searchByFilename(supabase, user!.id, query, requestedEventId, limit)
        );
      } catch (err) {
        if (searchType !== "auto") throw err;
        const { reportSystemError } = await import("@/lib/monitoring/report");
        await reportSystemError("search", err, { searchType, leg: "filename" });
      }

      if (filenameResults.length > 0 || searchType === "filename") {
        const fit = filenameResults.length > 0 && notes ? await notes : null;
        if (fit?.error) reportNotesLater(fit.error, { step: "fit" });
        return NextResponse.json({
          type: "filename",
          results: requestedEventId
            ? filenameResults
            : await withGallery(supabase, user!.id, filenameResults),
          count: filenameResults.length,
          // "overhead booth" is in one job's filenames and in eight galleries'
          // notes. Finding those photos needs the text model, which can be
          // asleep for 15 s, so the page shows these and asks for them next.
          galleriesMatch: fit?.few ?? false,
        });
      }
    }

    if (searchType === "notes") {
      const found = canSearchPictures(query) && !requestedEventId
        ? await searchNotesAlone(supabase, user!.id, query, scopeEventIds)
        : [];
      if (!found) return NextResponse.json({ error: "Gallery search failed" }, { status: 503 });
      const results = await withGallery(supabase, user!.id, found);
      return NextResponse.json({ type: "notes", results, count: results.length });
    }

    if (searchType === "semantic" || searchType === "auto") {
      if (!canSearchPictures(query)) {
        return NextResponse.json({
          type: "filename",
          results: [],
          count: 0,
          message: "Semantic search is not configured yet",
        });
      }

      const semanticResults = await galleryOnly(
        supabase,
        await searchBySemantic(supabase, user!.id, query, scopeEventIds, limit)
      );
      return NextResponse.json({
        type: "semantic",
        results: requestedEventId
          ? semanticResults
          : await withGallery(supabase, user!.id, semanticResults),
        count: semanticResults.length,
      });
    }

    return NextResponse.json({ error: "Invalid search type" }, { status: 400 });
  } catch (error) {
    const { reportSystemError } = await import("@/lib/monitoring/report");
    await reportSystemError("search", error, { searchType });
    return NextResponse.json({ error: "Search failed" }, { status: 500 });
  }
}

/** Search by filename or parsed name (fast, exact-ish matching) */
async function searchByFilename(
  supabase: SupabaseDB,
  userId: string,
  query: string,
  eventId: string | undefined,
  limit: number
) {
  // Ownership is scoped INSIDE the database by user id (migration 106), the
  // way semantic search already was. This used to send every owned event id
  // in one PostgREST in() filter, which travels in the URL: at 1,479 events
  // the gateway answered a bodiless 400 ("Bad Request") and archive-wide
  // search failed for every query (2026-12-07). Chunking the list fixed the
  // 400 but took 11.8 s for "smith"; the function takes 0.6 s. The function
  // matches the query literally, so "IMG_4532" no longer needs its _ blanked.
  const { data, error } = await supabase.rpc("search_images_by_filename", {
    target_user_id: userId,
    query: query.trim(),
    target_event_id: eventId,
    match_count: limit,
  });
  if (error) throw error;

  // Same duplicate-row collapse as the semantic path.
  const seen = new Set<string>();
  const deduped = (data ?? []).filter((img: Record<string, unknown>) => {
    const key = `${img.event_id}:${img.original_filename}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return Promise.all(
    deduped.map(async (img: Record<string, unknown>) => {
      const r2Key = img.r2_key as string;
      const thumbKey = getThumbnailKey(r2Key);
      const [thumbnailUrl, originalUrl] = await Promise.all([
        getPresignedDownloadUrl(thumbKey, 14400),
        getPresignedDownloadUrl(r2Key, 14400),
      ]);
      return {
        id: img.id,
        eventId: img.event_id,
        filename: img.original_filename,
        parsedName: img.parsed_name,
        r2Key,
        thumbnailUrl,
        originalUrl,
        score: 1.0,
        stackId: img.stack_id,
        stackRank: img.stack_rank,
      };
    })
  );
}

/** Images whose detected-face count satisfies a structural rule. */
async function searchByFaceCount(
  supabase: SupabaseDB,
  rule: ReturnType<typeof faceCountRule> & object,
  scopeEventIds: string[],
  limit: number
) {
  // One aggregate per event; a whole-archive "group" search over many events
  // is rare and still bounded by `limit`.
  const ids: string[] = [];
  for (const eventId of scopeEventIds) {
    const { data, error } = await supabase.rpc("count_faces_by_image", {
      target_event_id: eventId,
    });
    if (error) throw error;
    for (const row of applyFaceCountRule(data ?? [], rule)) ids.push(row.image_id);
    if (ids.length >= limit) break;
  }
  if (ids.length === 0) return [];
  // Page the id filter: PostgREST puts .in() values in the query string.
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < Math.min(ids.length, limit); i += 150) {
    const { data, error } = await supabase
      .from("images")
      .select("id, event_id, original_filename, parsed_name, r2_key, stack_id, stack_rank")
      .in("id", ids.slice(i, i + 150))
      .order("original_filename");
    if (error) throw error;
    rows.push(...(data ?? []));
  }
  return Promise.all(
    rows.map(async (img) => {
      const r2Key = img.r2_key as string;
      const [thumbnailUrl, originalUrl] = await Promise.all([
        getPresignedDownloadUrl(getThumbnailKey(r2Key), 14400),
        getPresignedDownloadUrl(r2Key, 14400),
      ]);
      return {
        id: img.id,
        eventId: img.event_id,
        filename: img.original_filename,
        parsedName: img.parsed_name,
        r2Key,
        thumbnailUrl,
        originalUrl,
        score: 1.0,
        stackId: img.stack_id,
        stackRank: img.stack_rank,
      };
    })
  );
}

/** Search by semantic similarity using SigLIP-2 embeddings */
async function searchBySemantic(
  supabase: SupabaseDB,
  userId: string,
  query: string,
  scopeEventIds: string[],
  limit: number
) {
  const embeddings = await embedTexts([query], {
    userId,
    eventId: scopeEventIds.length === 1 ? scopeEventIds[0] : null,
    purpose: "archive_search",
  });

  // The RPC requires the caller's user id and scopes at the DB level (a caller
  // cannot forget ownership). The post-filter below is belt-and-suspenders.
  // Threshold note: SigLIP cosines are small in magnitude — a real match is
  // often ~0.05-0.15 — so the floor mostly exists to drop pure noise.
  // Recall at the DB (low threshold), precision in filterSemanticMatches
  // (relative cut + floor — see src/lib/ai-index/search-filter.ts for the
  // calibration story). Fetch extra so the duplicate-row dedupe below can't
  // leave the page short.
  const { filterSemanticMatches, SEMANTIC_RPC_THRESHOLD } = await import(
    "@/lib/ai-index/search-filter"
  );
  // Omit rather than pass null — the RPC arg is `uuid default null::uuid`,
  // so an absent key takes the same all-events path.
  const singleEvent = scopeEventIds.length === 1 ? scopeEventIds[0] : undefined;
  const vector = JSON.stringify(embeddings[0]);
  const notesDeadline = new AbortController();
  const notesSearch = singleEvent
    ? Promise.resolve([])
    : searchByGalleryNotes(supabase, userId, query, vector, notesDeadline.signal);
  const { data, error } = await supabase.rpc("search_images_by_embedding", {
    query_embedding: vector,
    target_user_id: userId,
    target_event_id: singleEvent,
    match_threshold: SEMANTIC_RPC_THRESHOLD,
    match_count: Math.min(limit * 2, MAX_SEARCH_LIMIT * 2),
  });
  if (error) {
    notesDeadline.abort(PICTURES_FAILED);
    throw error;
  }
  // The pictures are ready: the notes get this much longer and no more.
  const timer = setTimeout(() => notesDeadline.abort(), NOTES_GRACE_MS);
  const fromNotes = await notesSearch;
  clearTimeout(timer);

  // Double-uploaded shoots hold duplicate rows for the same file; returning
  // both (identical thumbnails, identical scores) reads as a glitch. Keep the
  // best-scored row per (event, filename).
  const ownedSet = new Set(scopeEventIds);
  const seen = new Set<string>();
  const pictures = filterSemanticMatches(data || [])
    .filter((r: { event_id: string; original_filename: string }) => {
      if (!ownedSet.has(r.event_id)) return false;
      const key = `${r.event_id}:${r.original_filename}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
  // The notes' photos lead and are EXTRA: they take no place from a picture
  // match, and skip the similarity cut because the gallery is the answer.
  const noted = fromNotes.filter((r) => ownedSet.has(r.event_id));
  const noteIds = new Set(noted.map((r) => r.id));
  return toResults(withNoteMatches(noted, pictures), noteIds);
}

/** Database rows as the search page reads them, with links to the photos. */
function toResults(
  rows: { id: string; event_id: string; original_filename: string; r2_key: string; similarity: number }[],
  noteIds: ReadonlySet<string>
) {
  return Promise.all(
    rows.map(async (row) => {
      const [thumbnailUrl, originalUrl] = await Promise.all([
        getPresignedDownloadUrl(getThumbnailKey(row.r2_key), 14400),
        getPresignedDownloadUrl(row.r2_key, 14400),
      ]);
      return {
        id: row.id,
        eventId: row.event_id,
        filename: row.original_filename,
        r2Key: row.r2_key,
        thumbnailUrl,
        originalUrl,
        score: row.similarity,
        fromNotes: noteIds.has(row.id),
      };
    })
  );
}

/**
 * Picture search needs the text model's address. One or two characters are
 * keystrokes, not descriptions, and each would otherwise cost a model call.
 */
function canSearchPictures(query: string): boolean {
  return Boolean(process.env.MODAL_AI_EMBED_TEXT_URL) && query.trim().length >= 3;
}

/** How long a finished picture search waits for the notes. */
const NOTES_GRACE_MS = 1500;
/** Why the notes were dropped when search itself failed: that is one problem, reported once. */
const PICTURES_FAILED = "pictures failed";

/** More galleries than this and the word says nothing about which one. */
const NOTES_MAX_MATCHES = 40;
/** The check is one small table; ready filenames wait no longer than this for it. */
const NOTES_FIT_MS = 1500;

/** Do a few galleries' notes hold every word? No model needed. Never throws. */
async function galleryNotesFit(
  supabase: SupabaseDB,
  userId: string,
  query: string
): Promise<{ few: boolean; error?: unknown }> {
  const patterns = noteWordPatterns(query, { wholeWords: true });
  if (!patterns) return { few: false };
  try {
    let q = supabase
      .from("gallery_notes")
      .select("event_id, events!inner(user_id)")
      .eq("events.user_id", userId)
      .limit(NOTES_MAX_MATCHES + 1)
      .abortSignal(AbortSignal.timeout(NOTES_FIT_MS));
    for (const p of patterns) q = q.filter("words", "match", p);
    const { data, error } = await q;
    if (error) throw error;
    return { few: data.length > 0 && data.length <= NOTES_MAX_MATCHES };
  } catch (error) {
    return { few: false, error };
  }
}

/** The gallery matches beside filename matches. Null when it failed, so the page can say so. */
async function searchNotesAlone(supabase: SupabaseDB, userId: string, query: string, scopeEventIds: string[]) {
  const patterns = noteWordPatterns(query, { wholeWords: true });
  if (!patterns) return [];
  try {
    const [embedding] = await embedTexts([query], { userId, eventId: null, purpose: "archive_search" });
    const rows = await galleryNotesRows(supabase, userId, patterns, JSON.stringify(embedding), AbortSignal.timeout(10_000));
    const owned = new Set(scopeEventIds);
    const mine = rows.filter((r) => owned.has(r.event_id));
    return await toResults(mine, new Set(mine.map((r) => r.id)));
  } catch (err) {
    reportNotesLater(err, { step: "alone" });
    return null;
  }
}

async function galleryNotesRows(
  supabase: SupabaseDB,
  userId: string,
  patterns: string[],
  vector: string,
  signal: AbortSignal
) {
  const { data, error } = await supabase
    .rpc("search_images_by_gallery_notes", {
      query_embedding: vector,
      target_user_id: userId,
      word_patterns: patterns,
      max_matches: NOTES_MAX_MATCHES,
    })
    .abortSignal(signal);
  if (error) throw error;
  return data ?? [];
}

/** Reported after the response, and under its own name (see searchByGalleryNotes). */
function reportNotesLater(err: unknown, detail: Record<string, unknown>) {
  after(async () => {
    const { reportSystemError } = await import("@/lib/monitoring/report");
    await reportSystemError("search.notes", err, detail);
  });
}

/**
 * Photos from galleries whose written note holds every word of the query. A
 * second opinion beside the picture search, so a failure or a slow answer costs
 * only the extra results. It is reported after the response, under its own name:
 * alerts are limited to one an hour per name, and this must not use up the one
 * that says search itself is down.
 */
async function searchByGalleryNotes(
  supabase: SupabaseDB,
  userId: string,
  query: string,
  vector: string,
  signal: AbortSignal
) {
  const patterns = noteWordPatterns(query);
  if (!patterns) return [];
  try {
    return await galleryNotesRows(supabase, userId, patterns, vector, signal);
  } catch (err) {
    if (signal.reason === PICTURES_FAILED) return [];
    reportNotesLater(err, { timedOut: signal.aborted });
    return [];
  }
}

/**
 * Which gallery each archive-wide result came from, and whether that gallery is
 * behind a password: the search page names the gallery and will not let a
 * locked photo onto a picks link.
 */
async function withGallery<T extends { eventId: unknown }>(
  supabase: SupabaseDB,
  userId: string,
  results: T[]
): Promise<(T & { eventName: string; locked: boolean })[]> {
  const facts = await eventFacts(supabase, userId, results.map((r) => String(r.eventId)));
  return results.map((r) => {
    const event = facts.get(String(r.eventId));
    return { ...r, eventName: event?.name ?? "", locked: event?.locked ?? true };
  });
}

/**
 * Drop cover uploads (a client logo, is_cover_upload) from search results: it
 * is indexed like a photo, so "logo" found it, and Smart section could file it
 * into a section (lesson 184).
 */
async function galleryOnly<T extends { id: unknown }>(
  supabase: SupabaseDB,
  results: T[]
): Promise<T[]> {
  if (!results.length) return results;
  const covers = await coverUploadIdsAmong(supabase, results.map((r) => String(r.id)));
  return covers.size ? results.filter((r) => !covers.has(String(r.id))) : results;
}
