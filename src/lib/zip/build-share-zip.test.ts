import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Readable } from "node:stream";

// One in-memory zip_jobs row + one share; updates APPLY their filters.
const db = vi.hoisted(() => ({ job: {} as Record<string, unknown>, updates: [] as Record<string, unknown>[] }));
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (table === "shares") {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { id: "share-1", event_id: "ev-1" } }) }) }) };
      }
      return {
        select: () => ({ eq: () => ({ single: async () => ({ data: { ...db.job } }) }) }),
        update: (patch: Record<string, unknown>) => {
          const preds: ((r: Record<string, unknown>) => boolean)[] = [];
          const apply = () => {
            const hit = preds.every((p) => p(db.job));
            if (hit) { Object.assign(db.job, patch); db.updates.push(patch); }
            return hit;
          };
          const chain = {
            eq(col: string, v: unknown) { preds.push((r) => r[col] === v); return chain; },
            in(col: string, vs: unknown[]) { preds.push((r) => vs.includes(r[col])); return chain; },
            select: async () => ({ data: apply() ? [{ id: db.job.id }] : [], error: null }),
            then(res: (v: unknown) => void, rej?: (e: unknown) => void) {
              try { apply(); res({ data: null, error: null }); } catch (e) { rej?.(e); }
            },
          };
          return chain;
        },
      };
    },
  }),
}));
const deleted = vi.hoisted(() => [] as string[]);
const upload = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/r2/client", () => ({
  // Drain the archive like the real multipart upload would, or die at once.
  uploadStreamToR2: (_key: string, stream: Readable) =>
    upload.fail
      ? Promise.reject(new Error("R2 multipart upload failed"))
      : new Promise<void>((resolve, reject) => { stream.on("data", () => {}); stream.on("end", resolve); stream.on("error", reject); }),
  deleteFromR2: vi.fn(async (k: string) => void deleted.push(k)),
}));
const hooks = vi.hoisted(() => ({ duringBuild: (() => {}) as (archive: { destroyed: boolean }) => void | Promise<void> }));
vi.mock("@/lib/gallery/download-core", () => ({
  selectDownloadImages: async () => ({ ok: true, images: [], sectionsByImage: new Map(), eventUserId: null }),
  scopeFrom: (s: unknown) => s,
  ZIP_JOB_TTL_HOURS: 24,
}));
vi.mock("./append-images", () => ({
  appendImagesToArchive: async (archive: { destroyed: boolean }) => { await hooks.duringBuild(archive); return []; },
  missingFilesManifest: () => "",
}));
vi.mock("@/lib/monitoring/report", () => ({ reportSystemError: vi.fn(async () => {}) }));
vi.mock("@/lib/analytics/log", () => ({ logActivity: vi.fn() }));
vi.mock("@/lib/usage/record", () => ({ recordUsage: vi.fn(async () => {}) }));

import { buildShareZip } from "./build-share-zip";

beforeEach(() => {
  db.job = { id: "job-1", share_id: "share-1", status: "pending", scope: {} };
  db.updates = [];
  deleted.length = 0;
  hooks.duringBuild = () => {};
  upload.fail = false;
});

describe("buildShareZip finishing", () => {
  it("a normal build ends ready with its key", async () => {
    const out = await buildShareZip("job-1");
    expect(out.status).toBe("ready");
    expect(db.job.status).toBe("ready");
    expect(db.job.r2_key).toBe("zips/share-1/job-1.zip");
    expect(deleted).toEqual([]);
  });

  it("a lost 'building' write does not cost a finished ZIP", async () => {
    hooks.duringBuild = () => { db.job.status = "pending"; };
    const out = await buildShareZip("job-1");
    expect(out.status).toBe("ready");
    expect(deleted).toEqual([]);
  });

  it("a job declared dead mid-build stays dead and discards its ZIP", async () => {
    // The stalled sweep runs while this build is still uploading.
    hooks.duringBuild = () => { db.job.status = "error"; db.job.error = "stalled: ..."; };
    const out = await buildShareZip("job-1");
    expect(out.status).toBe("error");
    expect(db.job.status).toBe("error");
    expect(db.job.r2_key).toBeUndefined();
    expect(deleted).toEqual(["zips/share-1/job-1.zip"]);
  });

  it("a failed upload stops the producer instead of leaving it waiting forever", async () => {
    upload.fail = true;
    // Stand-in for the memory gate: wait until the archive is destroyed,
    // or give up after 2 s (which is the failure this guards against).
    let stopped = false;
    hooks.duringBuild = async (archive) => {
      const t = Date.now();
      while (!archive.destroyed && Date.now() - t < 2000) await new Promise((r) => setTimeout(r, 10));
      stopped = archive.destroyed;
    };
    await expect(buildShareZip("job-1")).rejects.toThrow(/multipart upload failed/);
    expect(stopped).toBe(true);
    expect(db.job.status).toBe("error");
  });
});
