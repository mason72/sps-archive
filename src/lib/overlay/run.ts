/**
 * One run of the overlay render job for one event: render every photo whose
 * branded copy is missing or from an older look, within a time budget.
 * Called by the Inngest `overlay-render` function, which re-fires itself
 * while work remains (the autoFocal pattern), and by scripts.
 *
 * Order per photo, and why: render and upload all three sizes, THEN record the
 * hash on the row, THEN delete the copies of the hash it replaced. A row never
 * names a copy that is not in R2, and a guest keeps the previous look until
 * the new one exists.
 */
import { createServiceClient } from "@/lib/supabase/server";
import { deleteFromR2 } from "@/lib/r2/client";
import { reportSystemError } from "@/lib/monitoring/report";
import { recordUsage } from "@/lib/usage/record";
import { loadOverlayPng, renderBrandedPhoto, type LoadedPng } from "./render";
import { brandedKey, isOverlayHash, liveOverlay } from "./state";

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

export interface OverlayProgress {
  /** Photos the overlay applies to. */
  total: number;
  /** Of those, how many have a copy of the CURRENT look. */
  current: number;
  /** How many have no branded copy at all (guests do not see these). */
  missing: number;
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
  const [total, current, missing] = await Promise.all([
    read(base()),
    read(base().eq("overlay_hash", hash)),
    read(base().is("overlay_hash", null)),
  ]);
  return { total, current, missing };
}

export interface RunResult {
  hash: string | null;
  rendered: number;
  failed: number;
  fromThumbnail: number;
  remaining: number;
}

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
  if (!event || !live) return { hash: null, rendered: 0, failed: 0, fromThumbnail: 0, remaining: 0 };

  const { hash, settings } = live;
  const main = await loadOverlayPng(settings.png!.key);
  let portrait: LoadedPng | null = null;
  if (settings.portraitPng) portrait = await loadOverlayPng(settings.portraitPng.key);
  const pngs = { main, portrait };

  let rendered = 0;
  let failed = 0;
  let fromThumbnail = 0;
  let bytes = 0;
  const skip = new Set<string>(); // failed this run: do not pick them again

  outer: for (;;) {
    if (Date.now() - started > budgetMs) break;
    const { data: batch, error } = await overlayCandidates(db, eventId)
      .or(`overlay_hash.is.null,overlay_hash.neq.${hash}`)
      .order("id", { ascending: true })
      .limit(BATCH + skip.size);
    if (error) throw error;
    const todo = (batch ?? []).filter((r) => !skip.has(r.id)).slice(0, BATCH);
    if (todo.length === 0) break;

    for (let i = 0; i < todo.length; i += PARALLEL) {
      if (Date.now() - started > budgetMs) break outer;
      await Promise.all(
        todo.slice(i, i + PARALLEL).map(async (row) => {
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
            // The look it replaced is no longer named by any row: remove it.
            const old = row.overlay_hash;
            if (isOverlayHash(old) && old !== hash) {
              await Promise.all(
                (["full", "lg", "md"] as const).map((size) =>
                  deleteFromR2(brandedKey(eventId, old, size, row.id)).catch(() => {})
                )
              );
            }
          } catch (err) {
            failed++;
            skip.add(row.id);
            await reportSystemError("overlay.render-photo", err, { eventId, imageId: row.id });
          }
        })
      );
    }
  }

  const { count: remaining, error: remErr } = await overlayCandidates(db, eventId)
    .or(`overlay_hash.is.null,overlay_hash.neq.${hash}`)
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
