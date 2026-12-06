/**
 * A small in-memory stand-in for the Supabase query builder, for route tests
 * that need to see WHICH rows a query was allowed to touch. Tests only; no
 * production code imports this.
 *
 * Rows live in plain arrays per table. Filters (`eq`, `neq`, `in`, `is`,
 * `not(col, "is", null)`, `like`, `not(col, "like", pattern)`, `gte`) are applied for real, and a dotted column
 * (`events.user_id`) reads the embedded object on the row, which is how an
 * `events!event_id!inner(user_id)` ownership join is modelled: put
 * `events: { user_id }` on the fixture row. Every query is logged in `calls`,
 * so a test can also assert the filters a route asked for.
 */

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

export interface FakeCall {
  table: string;
  op: "select" | "insert" | "update" | "delete" | "upsert";
  filters: { fn: string; args: unknown[] }[];
  payload?: unknown;
}

function read(row: Row, col: string): unknown {
  return col.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Row)[k] : undefined), row);
}

export function fakeSupabase(
  tables: Record<string, Row[]>,
  opts: { errors?: Record<string, { message: string }>; rpc?: (name: string, args: unknown) => unknown } = {}
) {
  const calls: FakeCall[] = [];

  function from(table: string) {
    const rows = (tables[table] ??= []);
    const filters: Filter[] = [];
    const call: FakeCall = { table, op: "select", filters: [] };
    calls.push(call);
    let head = false;
    let limitN: number | null = null;
    let payload: unknown = null;

    const q: Record<string, unknown> = {};
    const add = (fn: string, args: unknown[], f: Filter) => {
      call.filters.push({ fn, args });
      filters.push(f);
      return q;
    };
    q.select = (_cols?: string, o?: { count?: string; head?: boolean }) => {
      if (o?.head) head = true;
      return q;
    };
    q.eq = (c: string, v: unknown) => add("eq", [c, v], (r) => read(r, c) === v);
    q.neq = (c: string, v: unknown) => add("neq", [c, v], (r) => read(r, c) !== v);
    q.in = (c: string, vs: unknown[]) => add("in", [c, vs], (r) => vs.includes(read(r, c)));
    q.is = (c: string, v: unknown) => add("is", [c, v], (r) => (read(r, c) ?? null) === v);
    q.gte = (c: string, v: string) => add("gte", [c, v], (r) => String(read(r, c)) >= v);
    // SQL LIKE: `%` is any run of characters, `_` exactly one.
    const like = (pattern: string) =>
      new RegExp(
        "^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, "[\\s\\S]*").replace(/_/g, "[\\s\\S]") + "$"
      );
    q.like = (c: string, v: string) => add("like", [c, v], (r) => like(v).test(String(read(r, c) ?? "")));
    q.not = (c: string, op: string, v: unknown) =>
      add("not", [c, op, v], (r) =>
        op === "is"
          ? (read(r, c) ?? null) !== v
          : op === "like"
            ? !like(String(v)).test(String(read(r, c) ?? ""))
            : read(r, c) !== v
      );
    q.order = () => q;
    q.range = () => q;
    q.limit = (n: number) => {
      limitN = n;
      return q;
    };
    q.insert = (p: unknown) => {
      call.op = "insert";
      payload = p;
      call.payload = p;
      return q;
    };
    q.upsert = (p: unknown) => {
      call.op = "upsert";
      payload = p;
      call.payload = p;
      return q;
    };
    q.update = (p: unknown) => {
      call.op = "update";
      payload = p;
      call.payload = p;
      return q;
    };
    q.delete = () => {
      call.op = "delete";
      return q;
    };

    const run = () => {
      const err = opts.errors?.[`${table}:${call.op}`] ?? opts.errors?.[table];
      if (err) return { data: null, error: err, count: null };
      if (call.op === "insert" || call.op === "upsert") {
        const list = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const made = list.map((r) => ({ id: `gen-${rows.length + 1}`, ...r }));
        rows.push(...made);
        return { data: made, error: null, count: null };
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (call.op === "update") {
        for (const r of matched) Object.assign(r, payload as Row);
        return { data: matched, error: null, count: null };
      }
      if (call.op === "delete") {
        tables[table] = rows.filter((r) => !matched.includes(r));
        return { data: matched, error: null, count: null };
      }
      const data = limitN === null ? matched : matched.slice(0, limitN);
      return { data: head ? null : data, error: null, count: matched.length };
    };
    q.single = async () => {
      const r = run();
      if (r.error) return r;
      const list = (r.data as Row[] | null) ?? [];
      return list.length === 1
        ? { data: list[0], error: null }
        : { data: null, error: { message: "JSON object requested, multiple (or no) rows returned" } };
    };
    q.maybeSingle = async () => {
      const r = run();
      if (r.error) return r;
      const list = (r.data as Row[] | null) ?? [];
      return { data: list[0] ?? null, error: null };
    };
    q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej);
    return q;
  }

  return {
    client: {
      from,
      rpc: async (name: string, args: unknown) => ({ data: opts.rpc ? opts.rpc(name, args) : true, error: null }),
    } as never,
    calls,
    tables,
  };
}
