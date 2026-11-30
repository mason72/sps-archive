/**
 * How a gallery ZIP job that died gets marked dead.
 *
 * buildShareZip marks its own failures, but only failures it lives to see.
 * When the process is killed instead (the Inngest route's 800 s limit, or
 * memory), its catch never runs and the row stays "building" forever, with no
 * error anywhere. Found 2026-11-30: two "Download All" builds of one 1,209-photo
 * gallery (Okta Engineering Leadership Summit) sat "building" for five weeks;
 * the guests got a frozen progress toast for 20 minutes and a vague error.
 *
 * Two nets, one rule each:
 *  - zip-build's onFailure (Inngest gave up after its retry) -> failZipJob
 *  - zip-cleanup's daily sweep -> markStalledZipJobs, for anything the first
 *    net missed (a lost onFailure, a job whose event never ran)
 * and build-share-zip writes "ready" only over a row still pending/building, so a
 * job declared dead cannot come back pointing at a deleted file.
 * Both only touch rows still "pending"/"building", so a job that finished
 * between the decision and the write keeps its "ready".
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { deleteFromR2 } from "@/lib/r2/client";
import { reportSystemError } from "@/lib/monitoring/report";

type DB = SupabaseClient<Database>;

const LIVE_STATUSES = ["pending", "building"];

/**
 * A job older than this that is still pending/building is dead. Measured
 * 2026-11-30: the longest successful build on record took 4.8 minutes (3,001
 * photos, 12.6 GB). One attempt is capped at the Inngest route's maxDuration
 * (800 s) and zip-build retries once, so a running job ends within ~30 min.
 * But the clock starts at the CLICK (created_at), and zip-build runs two at a
 * time, so a job can queue behind doomed ones (~27 min each). Six hours needs
 * about thirteen of those ahead of it before a live job is misjudged, and the
 * sweep runs once a day, so a longer ceiling costs no detection time. If a
 * live job is misjudged anyway, build-share-zip refuses to mark it ready.
 */
export const ZIP_JOB_STALLED_AFTER_MS = 6 * 3600 * 1000;

/** Where a job's ZIP lands (build-share-zip.ts writes exactly this key). */
export function zipJobKey(shareId: string, jobId: string): string {
  return `zips/${shareId}/${jobId}.zip`;
}

/**
 * Mark one job dead because its Inngest run failed for good. Returns true if
 * a live row was changed. Never throws: it runs inside onFailure, where a
 * throw would only hide the original error.
 */
export async function failZipJob(
  supabase: DB,
  jobId: string,
  reason: string
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("zip_jobs")
      .update({ status: "error", error: reason })
      .eq("id", jobId)
      .in("status", LIVE_STATUSES)
      .select("id, share_id");
    if (error) throw new Error(error.message);
    const row = data?.[0];
    if (!row) return false; // already ready/error, or gone
    await deleteFromR2(zipJobKey(row.share_id, row.id)).catch(() => {});
    // Awaited: this is the last thing onFailure does, and the function may be
    // frozen the moment it returns, which would drop the alert.
    await reportSystemError("gallery.zip-job-died", reason, { jobId, shareId: row.share_id }).catch(() => {});
    return true;
  } catch (err) {
    await reportSystemError("gallery.zip-job-died", err, { jobId, stage: "marking" }).catch(() => {});
    return false;
  }
}

/**
 * Daily net: mark every pending/building job older than the stall limit as
 * dead, delete any object it may have left, and report them in ONE alert.
 * The rows are kept (status "error") so the next day's sweep removes them
 * after they have been visible for a day.
 */
export async function markStalledZipJobs(
  supabase: DB,
  now: number = Date.now()
): Promise<{ id: string; shareId: string }[]> {
  const cutoff = new Date(now - ZIP_JOB_STALLED_AFTER_MS).toISOString();
  const { data, error } = await supabase
    .from("zip_jobs")
    .update({
      status: "error",
      error: `stalled: still pending/building ${ZIP_JOB_STALLED_AFTER_MS / 3600000}h after it was requested (the build was killed before it could report)`,
    })
    .in("status", LIVE_STATUSES)
    .lt("created_at", cutoff)
    .select("id, share_id, images_done, image_count, created_at");
  if (error) throw new Error(`zip stalled sweep: ${error.message}`);
  const rows = data ?? [];
  for (const r of rows) {
    // A killed multipart upload leaves no object, but a build killed after
    // the upload finished and before the "ready" write leaves a whole one.
    await deleteFromR2(zipJobKey(r.share_id, r.id)).catch(() => {});
  }
  if (rows.length > 0) {
    // Awaited for the same reason: the sweep step ends right after this.
    await reportSystemError(
      "gallery.zip-job-stalled",
      `${rows.length} ZIP job(s) were stuck pending/building and have been marked failed`,
      {
        jobs: rows.slice(0, 20).map((r) => ({
          jobId: r.id,
          shareId: r.share_id,
          progress: `${r.images_done ?? 0}/${r.image_count ?? "?"}`,
          requestedAt: r.created_at,
        })),
      }
    ).catch(() => {});
  }
  return rows.map((r) => ({ id: r.id, shareId: r.share_id }));
}
