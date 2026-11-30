import { describe, it, expect, vi, beforeEach } from "vitest";

const deleted = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/r2/client", () => ({
  deleteFromR2: vi.fn(async (k: string) => void deleted.push(k)),
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));

import { failZipJob, markStalledZipJobs, ZIP_JOB_STALLED_AFTER_MS, zipJobKey } from "./job-failure";
import { reportSystemError } from "@/lib/monitoring/report";

type Row = { id: string; share_id: string; status: string; created_at: string; images_done: number; image_count: number; error?: string | null };

/**
 * A tiny in-memory zip_jobs table that APPLIES the filters it is given, so a
 * missing status guard changes the result instead of passing unnoticed.
 */
function fakeDb(rows: Row[], opts: { error?: string } = {}) {
  const filters: string[] = [];
  const client = {
    from(table: string) {
      expect(table).toBe("zip_jobs");
      return {
        update(patch: Partial<Row>) {
          const preds: ((r: Row) => boolean)[] = [];
          const chain = {
            eq(col: keyof Row, v: unknown) { filters.push(`eq:${String(col)}`); preds.push((r) => r[col] === v); return chain; },
            in(col: keyof Row, vs: unknown[]) { filters.push(`in:${String(col)}`); preds.push((r) => vs.includes(r[col])); return chain; },
            lt(col: keyof Row, v: string) { filters.push(`lt:${String(col)}`); preds.push((r) => String(r[col]) < v); return chain; },
            async select() {
              if (opts.error) return { data: null, error: { message: opts.error } };
              const hit = rows.filter((r) => preds.every((p) => p(r)));
              for (const r of hit) Object.assign(r, patch);
              return { data: hit.map((r) => ({ ...r })), error: null };
            },
          };
          return chain;
        },
      };
    },
  };
  return { client: client as never, filters };
}

const NOW = Date.parse("2026-11-30T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const row = (id: string, status: string, createdAgoMs: number): Row => ({
  id, share_id: "share-" + id, status, created_at: ago(createdAgoMs), images_done: 5, image_count: 10,
});

beforeEach(() => {
  deleted.length = 0;
  vi.mocked(reportSystemError).mockClear();
});

describe("markStalledZipJobs", () => {
  it("fails only pending/building jobs older than the stall limit, and reports them once", async () => {
    const old = ZIP_JOB_STALLED_AFTER_MS + 60_000;
    const rows = [
      row("dead-building", "building", 35 * 86400e3),
      row("dead-pending", "pending", old),
      row("young-building", "building", ZIP_JOB_STALLED_AFTER_MS - 60_000),
      row("old-ready", "ready", old),
      row("old-error", "error", old),
    ];
    const { client } = fakeDb(rows);
    const out = await markStalledZipJobs(client, NOW);
    expect(out.map((r) => r.id).sort()).toEqual(["dead-building", "dead-pending"]);
    expect(rows.find((r) => r.id === "dead-building")!.status).toBe("error");
    expect(rows.find((r) => r.id === "dead-building")!.error).toMatch(/^stalled/);
    expect(rows.find((r) => r.id === "young-building")!.status).toBe("building");
    expect(rows.find((r) => r.id === "old-ready")!.status).toBe("ready");
    expect(deleted.sort()).toEqual([zipJobKey("share-dead-building", "dead-building"), zipJobKey("share-dead-pending", "dead-pending")].sort());
    expect(reportSystemError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportSystemError).mock.calls[0][0]).toBe("gallery.zip-job-stalled");
  });

  it("is silent when nothing is stuck", async () => {
    const { client } = fakeDb([row("ok", "ready", 5 * 86400e3)]);
    expect(await markStalledZipJobs(client, NOW)).toEqual([]);
    expect(reportSystemError).not.toHaveBeenCalled();
  });

  it("throws on a database error instead of reporting zero", async () => {
    const { client } = fakeDb([], { error: "timeout" });
    await expect(markStalledZipJobs(client, NOW)).rejects.toThrow(/timeout/);
  });
});

describe("failZipJob", () => {
  it("marks a building job dead, deletes its key and reports it", async () => {
    const rows = [row("j1", "building", 60_000)];
    const { client } = fakeDb(rows);
    expect(await failZipJob(client, "j1", "build failed for good: killed")).toBe(true);
    expect(rows[0].status).toBe("error");
    expect(rows[0].error).toBe("build failed for good: killed");
    expect(deleted).toEqual([zipJobKey("share-j1", "j1")]);
    expect(vi.mocked(reportSystemError).mock.calls[0][0]).toBe("gallery.zip-job-died");
  });

  it("never touches a job that already finished", async () => {
    const rows = [row("j2", "ready", 60_000)];
    const { client } = fakeDb(rows);
    expect(await failZipJob(client, "j2", "late failure")).toBe(false);
    expect(rows[0].status).toBe("ready");
    expect(deleted).toEqual([]);
  });

  it("never throws, even when the database does", async () => {
    const { client } = fakeDb([], { error: "down" });
    await expect(failZipJob(client, "j3", "x")).resolves.toBe(false);
    expect(reportSystemError).toHaveBeenCalledTimes(1);
  });
});

describe("alerts are awaited, not fire-and-forget", () => {
  it("markStalledZipJobs does not resolve until its alert has been written", async () => {
    let release!: () => void;
    vi.mocked(reportSystemError).mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const { client } = fakeDb([row("dead", "building", 30 * 86400e3)]);
    let done = false;
    const p = markStalledZipJobs(client, NOW).then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    release();
    await p;
    expect(done).toBe(true);
  });

  it("failZipJob does not resolve until its alert has been written", async () => {
    let release!: () => void;
    vi.mocked(reportSystemError).mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const { client } = fakeDb([row("j", "building", 60_000)]);
    let done = false;
    const p = failZipJob(client, "j", "x").then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    release();
    await p;
    expect(done).toBe(true);
  });
});
