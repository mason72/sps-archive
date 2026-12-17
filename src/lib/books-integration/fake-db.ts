/**
 * A small in-memory stand-in for the PostgREST client, for the Books
 * integration's tests only. It supports exactly the calls guest-share.ts,
 * event-search.ts and guest-find.ts make (select / insert / update with eq,
 * in, order, limit, range, single, maybeSingle, `eq("settings->>key", …)`, and
 * `filter(col, "match", regex)`, Postgres's case-sensitive `~`, and `ilike`), plus the unique
 * index on `shares.slug` (23505) and an update that matches no row. Like
 * PostgREST, a select answers at most `maxRows` rows (1,000) with no error,
 * whatever limit or range it was given. Not imported by any route.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

type Row = Record<string, any>;
type DbError = { code?: string; message: string };
type Result = { data: any; error: DbError | null };

let seq = 0;
const newId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

export class FakeBooksDb {
  tables: Record<string, Row[]> = { events: [], images: [], shares: [] };
  /** Every operation, in order: [op, table]. Reads included. */
  log: [string, string][] = [];
  /** Make the next matching operation fail with this error. */
  failNext: { op: string; table: string; error: DbError } | null = null;
  /** Runs once, just before the next insert lands (to stage a race). */
  beforeNextInsert: (() => void) | null = null;
  /** Runs once, just before the next update is applied (an owner's switch-off mid-request). */
  beforeNextUpdate: (() => void) | null = null;
  /** Every update, in order: the patch and the ids of the rows it changed. */
  updates: { table: string; patch: Row; ids: string[] }[] = [];
  /** PostgREST's silent cap on every select. */
  maxRows = 1000;

  from(table: string) {
    return new Builder(this, table);
  }

  writes(table: string): string[] {
    return this.log.filter(([op, t]) => t === table && op !== "select").map(([op]) => op);
  }
}

class Builder implements PromiseLike<Result> {
  private op: "select" | "insert" | "update" = "select";
  private preds: ((r: Row) => boolean)[] = [];
  private payload: Row[] = [];
  private patch: Row = {};
  private lim: number | null = null;
  private sortBy: { col: string; asc: boolean }[] = [];
  private window: { from: number; to: number } | null = null;
  private mode: "many" | "single" | "maybe" = "many";

  constructor(private db: FakeBooksDb, private table: string) {}

  select() {
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = "insert";
    this.payload = (Array.isArray(rows) ? rows : [rows]).map((r) => ({ ...r }));
    return this;
  }
  update(patch: Row) {
    this.op = "update";
    this.patch = patch;
    return this;
  }
  eq(col: string, val: unknown) {
    const [base, key] = col.split("->>");
    this.preds.push((r) => (key ? r[base]?.[key] : r[base]) === val);
    return this;
  }
  in(col: string, vals: unknown[]) {
    this.preds.push((r) => vals.includes(r[col]));
    return this;
  }
  /** Postgres `ilike`: `%` any run, `_` one character, case folded; a NULL never matches. */
  ilike(col: string, pattern: string) {
    const body = [...pattern]
      .map((c) => (c === "%" ? ".*" : c === "_" ? "." : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("");
    const re = new RegExp(`^${body}$`, "isu");
    this.preds.push((r) => typeof r[col] === "string" && re.test(r[col]));
    return this;
  }
  /** Only "match" (`~`): a NULL never matches, like Postgres. */
  filter(col: string, op: string, val: string) {
    if (op !== "match") throw new Error(`FakeBooksDb: filter operator ${op} is not supported`);
    const re = new RegExp(val, "u");
    this.preds.push((r) => typeof r[col] === "string" && re.test(r[col]));
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.sortBy.push({ col, asc: opts?.ascending !== false });
    return this;
  }
  range(from: number, to: number) {
    this.window = { from, to };
    return this;
  }
  limit(n: number) {
    this.lim = n;
    return this;
  }
  single() {
    this.mode = "single";
    return this;
  }
  maybeSingle() {
    this.mode = "maybe";
    return this;
  }

  private run(): Result {
    this.db.log.push([this.op, this.table]);
    const fail = this.db.failNext;
    if (fail && fail.op === this.op && fail.table === this.table) {
      this.db.failNext = null;
      return { data: null, error: fail.error };
    }
    const rows = this.db.tables[this.table];
    if (this.op === "insert") {
      const hook = this.db.beforeNextInsert;
      this.db.beforeNextInsert = null;
      hook?.();
      for (const r of this.payload) {
        if (this.table === "shares" && rows.some((x) => x.slug === r.slug)) {
          return { data: null, error: { code: "23505", message: `duplicate key slug:${r.slug}` } };
        }
        if (!r.id) r.id = newId();
        if (r.created_at === undefined) r.created_at = new Date().toISOString();
      }
      rows.push(...this.payload);
      return this.shape(this.payload.map((r) => ({ ...r })));
    }
    if (this.op === "update") {
      const hook = this.db.beforeNextUpdate;
      this.db.beforeNextUpdate = null;
      hook?.();
    }
    let hit = rows.filter((r) => this.preds.every((p) => p(r)));
    if (this.op === "update") {
      // Like PostgREST: an update that matches no row is not an error, and
      // `.select()` after it returns the rows that were written (none).
      for (const r of hit) Object.assign(r, this.patch);
      this.db.updates.push({ table: this.table, patch: { ...this.patch }, ids: hit.map((r) => r.id) });
      return { data: hit.map((r) => ({ ...r })), error: null };
    }
    if (this.sortBy.length > 0) {
      // The first order() is the primary key, later ones break its ties.
      const keys = this.sortBy;
      hit = [...hit].sort((a, b) => {
        for (const { col, asc } of keys) {
          const c = a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0;
          if (c !== 0) return asc ? c : -c;
        }
        return 0;
      });
    }
    if (this.window) hit = hit.slice(this.window.from, this.window.to + 1);
    if (this.lim != null) hit = hit.slice(0, this.lim);
    hit = hit.slice(0, this.db.maxRows);
    return this.shape(hit.map((r) => ({ ...r })));
  }

  private shape(rows: Row[]): Result {
    if (this.mode === "many") return { data: rows, error: null };
    if (rows.length === 0) {
      return this.mode === "maybe" ? { data: null, error: null } : { data: null, error: { message: "no rows" } };
    }
    return { data: rows[0], error: null };
  }

  then<A = Result, B = never>(
    ok?: ((v: Result) => A | PromiseLike<A>) | null,
    bad?: ((e: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return Promise.resolve(this.run()).then(ok, bad);
  }
}
