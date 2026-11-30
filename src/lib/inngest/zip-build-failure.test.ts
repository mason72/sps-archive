import { describe, it, expect, vi } from "vitest";

// Capture every function's config instead of registering with Inngest.
const cfgs = vi.hoisted(() => [] as { id: string; onFailure?: (ctx: unknown) => Promise<void> }[]);
vi.mock("./client", () => ({
  inngest: {
    createFunction: (cfg: { id: string; onFailure?: (ctx: unknown) => Promise<void> }) => {
      cfgs.push(cfg);
      return {};
    },
  },
}));
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ marker: "db" }) }));
const failZipJob = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/zip/job-failure", () => ({ failZipJob, markStalledZipJobs: vi.fn() }));

import "./functions";

describe("zip-build onFailure", () => {
  const zipBuild = () => cfgs.find((c) => c.id === "zip-build")!;

  it("marks the job from Inngest's failure event as dead", async () => {
    // Inngest's onFailure event is inngest/function.failed, carrying the
    // ORIGINAL event under data.event.
    await zipBuild().onFailure!({
      event: { name: "inngest/function.failed", data: { event: { name: "zip/requested", data: { jobId: "job-123" } } } },
      error: new Error("Function timed out"),
    });
    expect(failZipJob).toHaveBeenCalledWith({ marker: "db" }, "job-123", "build failed for good: Function timed out");
  });

  it("does nothing without a job id", async () => {
    failZipJob.mockClear();
    await zipBuild().onFailure!({ event: { data: { event: { data: {} } } }, error: new Error("x") });
    expect(failZipJob).not.toHaveBeenCalled();
  });
});
