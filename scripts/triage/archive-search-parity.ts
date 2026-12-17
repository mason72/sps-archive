/**
 * Read-only parity check for the gallery-name search rule.
 *
 * The archive search box filters in the DATABASE (`eventNameSearchFilters`,
 * Postgres regexes) while TDP Books filters names in JAVASCRIPT
 * (`eventNameMatches`). Both claim to be one rule. This runs hundreds of
 * queries, built from the real gallery names of the account with the most
 * galleries, through both and prints every gallery they disagree on.
 *
 * A control proves the check can fail: the OLD archive rule (the whole query
 * as one phrase) must disagree on "AP Conference".
 *
 *   npx tsx scripts/triage/archive-search-parity.ts [--queries 400]
 */
import fs from "node:fs";
for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}
import { createServiceClient } from "@/lib/supabase/server";
import { readAllRows } from "@/lib/supabase/paged";
import {
  eventNameMatches,
  eventNameSearchFilters,
  significantQueryTokens,
  tokenizeEventText,
} from "@/lib/events/name-search";

interface Row {
  id: string;
  name: string | null;
  user_id: string;
}

const argIdx = process.argv.indexOf("--queries");
const QUERY_COUNT = argIdx > 0 ? Number(process.argv[argIdx + 1]) : 400;

/** Deterministic pseudo-random, so a run can be repeated exactly. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function main() {
  const db = createServiceClient();
  const all = (await readAllRows(() => db.from("events").select("id, name, user_id"))) as Row[];
  const byOwner = new Map<string, Row[]>();
  for (const r of all) byOwner.set(r.user_id, [...(byOwner.get(r.user_id) ?? []), r]);
  const [owner, events] = [...byOwner.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  console.log(`account ${owner.slice(0, 8)}: ${events.length} galleries`);

  const dbMatch = async (query: string): Promise<Set<string> | null> => {
    const filters = eventNameSearchFilters(query, { columns: ["name"], yearMatchesDate: false });
    if (!filters) return null;
    const rows = (await readAllRows(() => {
      let q = db.from("events").select("id").eq("user_id", owner);
      for (const f of filters) q = q.or(f);
      return q;
    })) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  };
  const jsMatch = (query: string): Set<string> => {
    const tokens = significantQueryTokens(query);
    return new Set(events.filter((e) => eventNameMatches(tokens, e.name ?? "")).map((e) => e.id));
  };

  // ── queries: fixed edge cases, then words and prefixes from real names ──
  const queries = [
    "AP Conference", "ap annual", "college board", "headshots", "headshot", "aug", "2025",
    "q4", "conf", "ai", "team photos", "o'brien", "eric's",
  ];
  // Accented names: the tokenizer folds "Café" to "cafe"; Postgres does not.
  // Each word of such a name is tried as typed AND folded.
  const accented = events.filter((e) => /[^\x00-\x7F]/.test(e.name ?? ""));
  console.log(`${accented.length} galleries have a non-ASCII character in the name`);
  for (const e of accented.slice(0, 40)) {
    for (const raw of (e.name ?? "").split(/\s+/)) {
      if (/[^\x00-\x7F]/.test(raw)) queries.push(raw, ...tokenizeEventText(raw));
    }
  }
  const rand = rng(20261217);
  while (queries.length < QUERY_COUNT) {
    const name = events[Math.floor(rand() * events.length)].name ?? "";
    const words = tokenizeEventText(name);
    if (words.length === 0) continue;
    const picked: string[] = [];
    for (let k = 0; k < 1 + Math.floor(rand() * 2); k++) {
      const w = words[Math.floor(rand() * words.length)];
      const cut = w.length > 3 && rand() < 0.4 ? 3 + Math.floor(rand() * (w.length - 3)) : w.length;
      picked.push(w.slice(0, cut));
    }
    queries.push(picked.join(" "));
  }

  let disagreements = 0;
  let checked = 0;
  let nonEmpty = 0;
  for (const q of queries) {
    const fromDb = await dbMatch(q);
    if (fromDb === null) continue;
    const fromJs = jsMatch(q);
    checked++;
    if (fromJs.size > 0) nonEmpty++;
    const onlyDb = [...fromDb].filter((id) => !fromJs.has(id));
    const onlyJs = [...fromJs].filter((id) => !fromDb.has(id));
    if (onlyDb.length || onlyJs.length) {
      disagreements++;
      const nm = (id: string) => events.find((e) => e.id === id)?.name;
      console.log(`DISAGREE "${q}": db-only ${onlyDb.map(nm).join(" | ") || "-"}; js-only ${onlyJs.map(nm).join(" | ") || "-"}`);
    }
  }
  const ap = jsMatch("AP Conference");
  console.log(`"AP Conference" finds: ${[...ap].map((id) => events.find((e) => e.id === id)?.name).join(" | ")}`);

  // ── the largest request the route can send: 8 long words, both columns ──
  const longest =
    "College Board AP Annual Conference 2026 Headshots internationalization Retrospective Celebration Extravaganza";
  const longFilters = eventNameSearchFilters(longest)!;
  const bytes = longFilters.map((f) => new URLSearchParams({ or: `(${f})` }).toString()).join("&").length;
  let lq = db.from("events").select("id").eq("user_id", owner);
  for (const f of longFilters) lq = lq.or(f);
  const { error: longError } = await lq.limit(1);
  console.log(`longest request (${bytes} bytes of filter): ${longError ? `REFUSED: ${longError.message}` : "accepted"}`);

  // ── control: the old phrase rule must disagree, or this check proves nothing ──
  const oldRows = (await readAllRows(() =>
    db.from("events").select("id").eq("user_id", owner).ilike("name", "%AP Conference%")
  )) as { id: string }[];
  const controlFails = oldRows.length !== ap.size;
  console.log(`control (old phrase rule on "AP Conference"): ${oldRows.length} vs ${ap.size} -> ${controlFails ? "disagrees, as it must" : "AGREES: control is broken"}`);

  console.log(`${checked} queries checked (${nonEmpty} with matches), ${disagreements} disagreements`);
  process.exit(disagreements === 0 && controlFails && !longError ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
