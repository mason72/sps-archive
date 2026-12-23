/**
 * Does search INSIDE a gallery return that gallery's best photos?
 *
 *   npx tsx scripts/triage/gallery-search-parity.ts
 *
 * Compares `search_images_by_embedding` with an event id (what guests, the
 * owner's preview and the dashboard call) against `score_images_by_embedding`,
 * which scores every photo and has no shortlist to get wrong. Read-only.
 *
 * Exit 0: every case matches. Exit 1: a photo from the true top was missing,
 * or the check could not run. It fails on the function as migration 050 left
 * it (0 of 100 for ordinary queries) and passes after migration 112.
 *
 * The queries are ordinary on purpose. A distinctive one ("ski lift chair" in
 * the ski gallery) passed even while search was broken, because those photos
 * are the archive's best match anyway.
 */
import fs from "node:fs";

for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const QUERIES = ["people with hats", "people laughing", "a man in a suit"];
const GALLERIES = ["Adobe Joyfest 2025", "Stripe Sessions 2026", "SCOPE 23"];
const WANT = 100;
/** Scores are float4: a tie at the cut-off is not a miss. */
const TIE = 1e-5;

async function main() {
  const { createClient } = await import("@supabase/supabase-js");
  const s = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

  const res = await fetch(process.env.MODAL_AI_EMBED_TEXT_URL!, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pipeline_key: process.env.VIDEO_PIPELINE_KEY, texts: QUERIES }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`embed_text ${res.status}`);
  const { embeddings } = (await res.json()) as { embeddings: number[][] };

  const { data: events, error: evErr } = await s.from("events").select("id, name, user_id").in("name", GALLERIES);
  if (evErr) throw evErr;
  if (events?.length !== GALLERIES.length) throw new Error(`found ${events?.length ?? 0} of ${GALLERIES.length} test galleries`);

  let bad = 0;
  for (const ev of events) {
    // The scorer rates cover uploads (a logo) too; search leaves them out.
    const covers = await s.from("images").select("id").eq("event_id", ev.id).eq("is_cover_upload", true);
    if (covers.error) throw covers.error;
    const coverIds = new Set(covers.data.map((r) => r.id));
    for (const [i, q] of QUERIES.entries()) {
      const base = {
        query_embedding: JSON.stringify(embeddings[i]),
        target_user_id: ev.user_id,
        target_event_id: ev.id,
      };
      const truth = await s
        .rpc("score_images_by_embedding", base)
        .order("similarity", { ascending: false })
        .order("id")
        .limit(WANT + coverIds.size);
      if (truth.error) throw truth.error;
      const started = Date.now();
      const got = await s.rpc("search_images_by_embedding", { ...base, match_threshold: -1, match_count: WANT });
      if (got.error) throw got.error;
      const ms = Date.now() - started;

      const best = (truth.data as { id: string; similarity: number }[])
        .filter((r) => !coverIds.has(r.id))
        .slice(0, WANT);
      if (!best.length) throw new Error(`${ev.name}: no indexed photos to compare`);
      const rows = got.data as { id: string; similarity: number }[];
      const have = new Set(rows.map((r) => r.id));
      // filterSemanticMatches trusts row 0 to be the best score.
      const ranked =
        rows.every((r, k) => k === 0 || rows[k - 1].similarity >= r.similarity - TIE) &&
        Math.abs((rows[0]?.similarity ?? -1) - best[0].similarity) < TIE;
      const stranger = await s.rpc("search_images_by_embedding", { ...base, target_user_id: "00000000-0000-0000-0000-000000000001" });
      if (stranger.error) throw stranger.error;
      const leaked = (stranger.data as unknown[]).length;
      const cut = best[best.length - 1].similarity + TIE;
      const missing = best.filter((r) => r.similarity > cut && !have.has(r.id)).length;
      const ok = missing === 0 && have.size === best.length && ranked && leaked === 0;
      if (!ok) bad++;
      console.log(`${ok ? "ok  " : "FAIL"} ${ev.name} | "${q}" | returned ${have.size} of ${best.length}, ${missing} of the best missing | ranked ${ranked} | to another owner ${leaked} | ${ms} ms`);
    }
  }
  console.log(bad ? `FAILED: ${bad} case(s)` : "PASSED: gallery search matches the exact answer");
  process.exit(bad ? 1 : 0);
}

main().catch((err) => {
  console.error("CHECK DID NOT RUN:", err.message ?? err);
  process.exit(1);
});
