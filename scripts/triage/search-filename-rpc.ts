/**
 * Time search_images_by_filename (migration 106) through PostgREST, the way
 * /api/search calls it. Read-only.
 *   npx tsx scripts/triage/search-filename-rpc.ts <userId> [eventId] -- <query> [<query> ...]
 */
import fs from "node:fs";
for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}
async function main() {
  const { createServiceClient } = await import("../../src/lib/supabase/server");
  const sb = createServiceClient();
  const args = process.argv.slice(2);
  const sep = args.indexOf("--");
  const [userId, eventId] = args.slice(0, sep);
  for (const q of args.slice(sep + 1)) {
    const t = Date.now();
    const { data, error, status } = await sb.rpc("search_images_by_filename", {
      target_user_id: userId,
      query: q,
      target_event_id: eventId,
      match_count: 50,
    });
    const first = (data ?? [])[0]?.original_filename ?? "-";
    console.log(`${eventId ? "event " : "archive"} q=${JSON.stringify(q)} status=${status} rows=${data?.length ?? "-"} ${Date.now() - t}ms first=${first}${error ? ` err=${error.message}` : ""}`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
