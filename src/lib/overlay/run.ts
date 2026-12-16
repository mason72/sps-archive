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
 * A photo that fails twice in one run is marked failed for this look
 * (`overlayFailedMarker`), which holds it back from guests and stops it being
 * "work", so a busy gallery cannot keep re-firing a job that will fail again.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { isR2NotFound } from "@/lib/r2/client";
import { reportSystemError } from "@/lib/monitoring/report";
import { recordUsage } from "@/lib/usage/record";
import { loadOverlayPng, renderBrandedPhoto, type LoadedPng } from "./render";
import { liveOverlay, overlayFailedMarker } from "./state";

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
 * PostgREST filter for the photos still owed a copy of the look `hash`: no
 * copy, or a copy of another look, and not already marked failed for this one.
 * `hash` is a 16-hex hash (liveOverlay), so it is safe inside the filter.
 */
export function owedFilter(hash: string): string {
  return `overlay_hash.is.null,and(overlay_hash.neq.${hash},overlay_hash.neq.${overlayFailedMarker(hash)})`;
}

export interface OverlayProgress {
  /** Photos the overlay applies to. */
  total: number;
  /** Of those, how many have a copy of the CURRENT look. */
  current: number;
  /** How many have no branded copy at all (guests do not see these). */
  missing: number;
  /** How many the job gave up on for this look (guests do not see these). */
  failed: number;
}

/** Counted for the Design panel. Three head counts; throws on a failed read. */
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
  const [total, current, missing, failed] = await Promise.all([
    read(base()),
    read(base().eq("overlay_hash", hash)),
    read(base().is("overlay_hash", null)),
    read(base().eq("overlay_hash", overlayFailedMarker(hash))),
  ]);
  return { total, current, missing, failed };
}

export interface RunResult {
  hash: string | null;
  rendered: number;
  /** Marked failed for this look in this run. */
  failed: number;
  fromThumbnail: number;
  remaining: number;
  /** The overlay image itself is gone or unusable: nothing could be rendered. */
  pngMissing?: true;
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
  const failedMarker = overlayFailedMarker(hash);

  let pngs: { main: LoadedPng; portrait: LoadedPng | null };
  try {
    pngs = {
      main: await loadOverlayPng(settings.png!.key),
      portrait: settings.portraitPng ? await loadOverlayPng(settings.portraitPng.key) : null,
    };
  } catch (err) {
    // A blip is retried by Inngest (throw). A PNG that is GONE can never
    // render this look: mark every photo owed it as failed, so nothing keeps
    // re-firing the job, and say so once. Uploading the image again is a new
    // key, so a new look, and every photo is tried again.
    if (!isR2NotFound(err)) throw err;
    const { count, error } = await db
      .from("images")
      .update({ overlay_hash: failedMarker }, { count: "exact" })
      .eq("event_id", eventId)
      .eq("thumbnail_generated", true)
      .eq("is_cover_upload", false)
      .neq("media_type", "video")
      .not("r2_key", "is", null)
      .or(owedFilter(hash));
    if (error) throw error;
    await reportSystemError("overlay.png-missing", err, { eventId, hash, marked: count ?? 0 });
    return { hash, ...NOTHING, failed: count ?? 0, pngMissing: true };
  }

  let rendered = 0;
  let failed = 0;
  let fromThumbnail = 0;
  let bytes = 0;
  // Failed once this run: tried again after the rest, then marked failed.
  const failedOnce = new Set<string>();
  const done = new Set<string>();

  const renderOne = async (row: { id: string; r2_key: string | null }) => {
    try {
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
        .update({ overlay_hash: hash })
        .eq("id", row.id)
        .eq("event_id", eventId);
      if (upErr) throw upErr;
      rendered++;
      bytes += r.bytes;
      if (r.fromThumbnail) fromThumbnail++;
      done.add(row.id);
    } catch (err) {
      if (!failedOnce.has(row.id)) {
        failedOnce.add(row.id);
        return;
      }
      done.add(row.id);
      failed++;
      const { error: markErr } = await db
        .from("images")
        .update({ overlay_hash: failedMarker })
        .eq("id", row.id)
        .eq("event_id", eventId);
      await reportSystemError("overlay.render-photo", err, {
        eventId,
        imageId: row.id,
        marked: !markErr,
      });
    }
  };

  outer: for (;;) {
    if (Date.now() - started > budgetMs) break;
    const { data: batch, error } = await overlayCandidates(db, eventId)
      .or(owedFilter(hash))
      .order("id", { ascending: true })
      .limit(BATCH + done.size + failedOnce.size);
    if (error) throw error;
    const rows = (batch ?? []).filter((r) => !done.has(r.id));
    // First tries first; a photo that failed once waits until nothing else is left.
    const fresh = rows.filter((r) => !failedOnce.has(r.id));
    const todo = (fresh.length > 0 ? fresh : rows).slice(0, BATCH);
    if (todo.length === 0) break;

    for (let i = 0; i < todo.length; i += PARALLEL) {
      if (Date.now() - started > budgetMs) break outer;
      await Promise.all(todo.slice(i, i + PARALLEL).map(renderOne));
    }
  }

  const { count: remaining, error: remErr } = await overlayCandidates(db, eventId)
    .or(owedFilter(hash))
    .limit(1);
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
