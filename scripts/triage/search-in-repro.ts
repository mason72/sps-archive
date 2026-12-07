/**
 * Archive-wide filename search vs PostgREST's in() URL limit. Read-only.
 * 2026-12-07: all 1,479 event ids in one in() list → bodiless 400 "Bad Request".
 * Prints the single-query result at growing sizes (the control), then checks the
 * chunked read (src/app/api/search/route.ts) returns the SAME rows where the
 * single query still works, and succeeds on the full list.
 *   npx tsx scripts/triage/search-in-repro.ts <userId> [query] [limit]
 */
import fs from "node:fs";
for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

async function main() {
  const { createServiceClient } = await import("../../src/lib/supabase/server");
  const { readAllRows, idChunks, fetchPagesInWaves } = await import("../../src/lib/supabase/paged");
  const sb = createServiceClient();
  const [userId, q = "smith", limitArg = "50"] = process.argv.slice(2);
  const limit = Number(limitArg);
  const events = await readAllRows(() => sb.from("events").select("id").eq("user_id", userId));
  const ids = events.map((e) => (e as { id: string }).id);
  const single = (scope: string[]) =>
    sb.from("images").select("id, original_filename").in("event_id", scope)
      .or(`original_filename.ilike.%${q}%,parsed_name.ilike.%${q}%`).order("original_filename").limit(limit);
  const chunked = async (scope: string[]) => {
    const chunks = idChunks(scope);
    const pages = await fetchPagesInWaves((i) => single(chunks[i]), 0, chunks.length);
    return pages.flatMap((p) => p.data ?? [])
      .sort((a, b) => String(a.original_filename).localeCompare(String(b.original_filename)))
      .slice(0, limit);
  };
  for (const n of [100, 300, 1000, ids.length]) {
    const r = await single(ids.slice(0, n));
    console.log(`single  ids=${n} status=${r.status} rows=${r.data?.length ?? "-"} err=${r.error ? r.error.message || "(empty)" : "none"}`);
  }
  for (const n of [300, ids.length]) {
    const t = Date.now();
    const rows = await chunked(ids.slice(0, n));
    console.log(`chunked ids=${n} rows=${rows.length} ${Date.now() - t}ms`);
    if (n === 300) {
      const ref = (await single(ids.slice(0, 300))).data ?? [];
      const a = new Set(ref.map((r) => r.id)), b = new Set(rows.map((r) => r.id));
      const same = a.size === b.size && [...a].every((x) => b.has(x));
      console.log(`parity@300: ${same ? "SAME rows" : `DIFFERENT (single ${a.size}, chunked ${b.size})`}`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
