/**
 * One run of the overlay render job for one event: render every photo whose
 * branded copy is missing or from an older look, within a time budget.
 * Called by the Inngest `overlay-render` function, which re-fires itself
 * while work remains (the autoFocal pattern), and by scripts.
 *
 * Order per photo, and why: render and upload all three sizes, THEN record the
 * hash on the row. A row never names a copy that is not in R2, and a guest
 * keeps the previous look until the new one exists. Copies of a look no row
 * names any more are removed later by `overlay-cleanup` (cleanup.ts), not
 * here: deleting them at once broke galleries open on the old look.
 *
 * A photo that fails twice in a row, and every owed photo when the overlay
 * image itself is unusable, gets `overlay_failed_hash` = this look. That
 * stops it counting as work, so a busy gallery cannot keep re-firing a job
 * that will only fail again, and it leaves `overlay_hash` alone, so a guest
 * keeps the photo's previous look if it had one.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { reportSystemError } from "@/lib/monitoring/report";
import { recordUsage } from "@/lib/usage/record";
import { loadOverlayPng, OverlayPngUnusable, renderBrandedPhoto, type LoadedPng } from "./render";
import { liveOverlay } from "./state";

type Db = ReturnType<typeof createServiceClient>;

const BATCH = 12;
/** Two at a time: a full-size composite of a 45 MP frame holds ~200 MB. */
const PARALLEL = 2;

/** The photos an overlay applies to. Videos and cover uploads are not framed. */
export function overlayCandidates(db: Db, eventId: string) {
  return db
    .from("images")
    .select("id, r2_key, overlay_hash", { count: "exact" })
    .eq("event_id", eventId)
    .eq("thumbnail_generated", true)
    .eq("is_cover_upload", false)
    .neq("media_type", "video")
    .not("r2_key", "is", null);
}

/**
 * Narrow a query to the photos still owed a copy of the look `hash`: no copy
 * or a copy of another look, AND not given up on for this look. Two `.or()`
 * calls are ANDed by PostgREST. `hash` is a 16-hex hash (liveOverlay), so it
 * is safe inside the filter.
 */
export function owed<Q extends { or: (f: string) => Q }>(q: Q, hash: string): Q {
  return q
    .or(`overlay_hash.is.null,overlay_hash.neq.${hash}`)
    .or(`overlay_failed_hash.is.null,overlay_failed_hash.neq.${hash}`);
}

export interface OverlayProgress {
  /** Photos the overlay applies to. */
  total: number;
  /** Of those, how many have a copy of the CURRENT look. */
  current: number;
  /** How many have no branded copy at all (guests do not see these). */
  missing: number;
  /** How many the job gave up on for this look (guests see their previous copy, if any). */
  failed: number;
  /** How many the job still has to render: the panel is settled at 0. */
  owed: number;
}

/**
 * Counted for the Design panel. Head counts; throws on a failed read. `owed`
 * is counted with the same owed() the job uses, never derived by subtraction,
 * so the panel and the job cannot disagree about "done". (A subtraction
 * missed photos with no copy at all: `neq` is never true on a NULL column.)
 */
export async function overlayProgress(db: Db, eventId: string, hash: string): Promise<OverlayProgress> {
  const base = () =>
    db
      .from("images")
      .select("id", { count: "exact", head: true })
      .eq("event_id", eventId)
      .eq("thumbnail_generated", true)
      .eq("is_cover_upload", false)
      .neq("media_type", "video")
      .not("r2_key", "is", null);
  // A failed head request has an empty message; the status says what it was.
  const read = async (q: ReturnType<typeof base>) => {
    const { count, error, status } = await q;
    if (error) throw new Error(`overlay progress count failed (HTTP ${status}): ${error.message}`);
    return count ?? 0;
  };
  const [total, current, missing, failed, owedCount] = await Promise.all([
    read(base()),
    read(base().eq("overlay_hash", hash)),
    read(base().is("overlay_hash", null)),
    read(base().eq("overlay_failed_hash", hash).or(`overlay_hash.is.null,overlay_hash.neq.${hash}`)),
    read(owed(base(), hash)),
  ]);
  return { total, current, missing, failed, owed: owedCount };
}

export interface RunResult {
  hash: string | null;
  rendered: number;
  /** Given up on for this look in this run. */
  failed: number;
  fromThumbnail: number;
  remaining: number;
  /** The overlay image itself is unusable: nothing could be rendered. */
  pngUnusable?: true;
}

const NOTHING = { rendered: 0, failed: 0, fromThumbnail: 0, remaining: 0 };

export async function runOverlayRender(eventId: string, budgetMs: number): Promise<RunResult> {
  const db = createServiceClient();
  const started = Date.now();

  const { data: event, error: evErr } = await db
    .from("events")
    .select("id, user_id, settings")
    .eq("id", eventId)
    .maybeSingle();
  if (evErr) throw evErr;
  const live = event ? liveOverlay(eventId, event.settings) : null;
  // Off, or broken (a PNG this event may not use): nothing to render. The
  // Design panel says "upload it again" for broken; it is not a system fault.
  if (!event || !live || live.broken) return { hash: live?.hash ?? null, ...NOTHING };

  const { hash, settings } = live;

  let pngs: { main: LoadedPng; portrait: LoadedPng | null };
  try {
    pngs = {
      main: await loadOverlayPng(settings.png!.key, { pieces: settings.mode === "split" }),
      portrait: settings.portraitPng
        ? await loadOverlayPng(settings.portraitPng.key, { pieces: settings.mode === "split" })
        : null,
    };
  } catch (err) {
    // A storage blip is retried by Inngest (throw). An image that can never
    // be used (gone, too big, unreadable) cannot render this look: give up on
    // it for every photo owed it, so nothing keeps re-firing the job, and say
    // so once. Uploading the image again is a new key, so a new look.
    if (!(err instanceof OverlayPngUnusable)) throw err;
    const { count, error } = await owed(
      db
        .from("images")
        .update({ overlay_failed_hash: hash }, { count: "exact" })
        .eq("event_id", eventId)
        .eq("thumbnail_generated", true)
        .eq("is_cover_upload", false)
        .neq("media_type", "video")
        .not("r2_key", "is", null),
      hash
    );
    if (error) throw error;
    await reportSystemError("overlay.png-unusable", err, { eventId, hash, marked: count ?? 0 });
    return { hash, ...NOTHING, failed: count ?? 0, pngUnusable: true };
  }

  let rendered = 0;
  let failed = 0;
  let fromThumbnail = 0;
  let bytes = 0;
  // Photos finished this run, framed or given up on: never picked twice.
  const done = new Set<string>();

  const renderOnce = async (row: { id: string; r2_key: string | null }) => {
    const r = await renderBrandedPhoto({
      eventId,
      imageId: row.id,
      r2Key: row.r2_key!,
      hash,
      settings,
      pngs,
    });
    const { error: upErr } = await db
      .from("images")
      .update({ overlay_hash: hash, overlay_failed_hash: null })
      .eq("id", row.id)
      .eq("event_id", eventId);
    if (upErr) throw upErr;
    return r;
  };

  const renderOne = async (row: { id: string; r2_key: string | null }) => {
    done.add(row.id);
    let firstErr: unknown;
    // Two tries back to back: a storage blip gets its second chance at once,
    // so a slow failure cannot outlast the budget and never be recorded.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await renderOnce(row);
        rendered++;
        bytes += r.bytes;
        if (r.fromThumbnail) fromThumbnail++;
        return;
      } catch (err) {
        firstErr ??= err;
      }
    }
    const { error: markErr } = await db
      .from("images")
      .update({ overlay_failed_hash: hash })
      .eq("id", row.id)
      .eq("event_id", eventId);
    // Counted only once recorded: an unrecorded failure is still owed, and
    // must not count as progress that re-fires the job for it.
    if (!markErr) failed++;
    await reportSystemError("overlay.render-photo", firstErr, {
      eventId,
      imageId: row.id,
      marked: !markErr,
    });
  };

  outer: for (;;) {
    if (Date.now() - started > budgetMs) break;
    const { data: batch, error } = await owed(overlayCandidates(db, eventId), hash)
      .order("id", { ascending: true })
      .limit(BATCH + done.size);
    if (error) throw error;
    const todo = (batch ?? []).filter((r) => !done.has(r.id)).slice(0, BATCH);
    if (todo.length === 0) break;

    for (let i = 0; i < todo.length; i += PARALLEL) {
      if (Date.now() - started > budgetMs) break outer;
      await Promise.all(todo.slice(i, i + PARALLEL).map(renderOne));
    }
  }

  const { count: remaining, error: remErr } = await owed(overlayCandidates(db, eventId), hash).limit(1);
  if (remErr) throw remErr;

  if (rendered > 0 && event.user_id) {
    await recordUsage({
      userId: event.user_id,
      eventId,
      kind: "overlay_render",
      quantity: rendered,
      unit: "images",
      metadata: { bytes, failed, fromThumbnail, hash },
    });
  }

  return { hash, rendered, failed, fromThumbnail, remaining: remaining ?? 0 };
}
