import { describe, expect, it } from "vitest";
import {
  assessCapacity,
  computeSizeFor,
  findingsToAlert,
  meanDaily,
  type BacklogReading,
  type CapacityReading,
  type Finding,
} from "./capacity";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const NOW = new Date("2026-10-04T18:00:00Z");

/** A healthy Medium database. Each test bends one number. */
const healthy: CapacityReading = {
  db_bytes: 10 * GB,
  shared_buffers_bytes: 1024 * MB,
  effective_cache_bytes: 3072 * MB,
  max_connections: 120,
  connections: 12,
  vector_index_bytes: 700 * MB,
  timeouts_6h: 1,
  timeout_contexts_6h: { "api/stats": 1 },
  sweep_failures_2h: 0,
};

const quietBacklog: BacklogReading = {
  backlog_photos: 0,
  backlog_events: 0,
  indexed_24h: 4000,
  newest_indexed_at: "2026-10-04T17:50:00Z",
};

const keys = (findings: Finding[]) => findings.map((f) => `${f.key}:${f.severity}`);
const assess = (capacity: CapacityReading | null, backlog: BacklogReading | null, errors: string[] = []) =>
  assessCapacity({ capacity, backlog, errors }, { now: NOW });

describe("computeSizeFor", () => {
  it("reads the compute size from shared_buffers (a quarter of memory)", () => {
    expect(computeSizeFor(256 * MB).name).toBe("Micro"); // measured 2026-10-04
    expect(computeSizeFor(1024 * MB).name).toBe("Medium"); // measured 2026-10-04
    expect(computeSizeFor(2048 * MB).name).toBe("Large");
  });
});

describe("assessCapacity", () => {
  it("says nothing about a healthy database", () => {
    expect(assess(healthy, quietBacklog)).toEqual([]);
  });

  it("reproduces the 2026-10-04 incident from its real readings", () => {
    // Micro, measured that morning: 691 MB of vector indexes on 768 MB of
    // cache, 9.9 GB of data, ~125 timeouts per 6 hours, a dead sweep, and a
    // 471,923-photo backlog moving ~11,000 a day.
    const incident: CapacityReading = {
      db_bytes: 9.9 * GB,
      shared_buffers_bytes: 256 * MB,
      effective_cache_bytes: 768 * MB,
      max_connections: 60,
      connections: 26,
      vector_index_bytes: 691 * MB,
      timeouts_6h: 127,
      timeout_contexts_6h: { "ai-index": 115, "inngest.ai-index-sweep": 12 },
      sweep_failures_2h: 4,
    };
    const backlog: BacklogReading = {
      backlog_photos: 471923,
      backlog_events: 333,
      indexed_24h: 11152,
      newest_indexed_at: "2026-10-04T17:59:00Z",
    };
    const findings = assess(incident, backlog);
    expect(keys(findings)).toEqual([
      "vector-memory:critical",
      "db-size:critical",
      "timeouts:critical",
      "sweep-failing:critical",
      "ai-backlog:warn",
    ]);
    // The action names the next size up and what it costs.
    expect(findings[0].action).toContain("Micro to Small");
    expect(findings[4].headline).toContain("42 days");
  });

  it("warns before the vector indexes outgrow memory, and names the next size", () => {
    const f = assess({ ...healthy, vector_index_bytes: 1900 * MB }, quietBacklog);
    expect(keys(f)).toEqual(["vector-memory:warn"]);
    expect(f[0].action).toContain("Medium to Large");
    expect(f[0].action).toContain("$110");
  });

  it("stays quiet at 2026-11-21's reading: 50% was slow under a burst, not broken", () => {
    const f = assess({ ...healthy, vector_index_bytes: 1542 * MB }, quietBacklog);
    expect(keys(f)).toEqual([]);
  });

  it("recommends the size that clears the numbers, not just the next one", () => {
    // 3.8 GB of vector indexes: Large (6 GB cache) would sit above its 60% warn
    // line, so the recommendation skips it.
    const f = assess({ ...healthy, vector_index_bytes: 3800 * MB }, quietBacklog);
    expect(keys(f)).toEqual(["vector-memory:critical"]);
    expect(f[0].action).toContain("Medium to XL");
  });

  it("flags a database too slow to read as critical, with the reason", () => {
    const f = assess(null, quietBacklog, ["capacity_snapshot: statement timeout"]);
    expect(keys(f)).toEqual(["unreadable:critical"]);
    expect(f[0].detail).toContain("statement timeout");
  });

  it("keeps reporting capacity when only the backlog count fails", () => {
    const f = assess({ ...healthy, timeouts_6h: 60 }, null, ["ai_backlog_snapshot: timeout"]);
    expect(keys(f)).toEqual(["timeouts:critical", "backlog-unreadable:warn"]);
  });

  it("calls a stopped lane stalled only when work has waited the whole time", () => {
    const idle = { ...quietBacklog, newest_indexed_at: "2026-10-04T10:00:00Z" };
    const waiting = { ...idle, backlog_photos: 7104, backlog_events: 1 };
    const at = (backlog: BacklogReading, earlier: number | null) =>
      keys(
        assessCapacity(
          { capacity: healthy, backlog, errors: [] },
          { now: NOW, earlierBacklogPhotos: earlier }
        )
      );
    // A few stray videos or given-up photos are not a backlog.
    expect(at({ ...idle, backlog_photos: 40, backlog_events: 3 }, 40)).toEqual([]);
    // The busy-morning case: lane idle overnight, an upload began 20 minutes
    // ago, nothing was waiting three hours ago. Not stalled.
    expect(at(waiting, 0)).toEqual([]);
    // No reading that old yet (first hours after deploy): not claimed.
    expect(at(waiting, null)).toEqual([]);
    // The same photos were already waiting three hours ago: stalled.
    expect(at(waiting, 7104)).toEqual(["ai-stalled:critical"]);
  });

  it("does not call the lane stalled when the kill switch is off", () => {
    const stopped = {
      capacity: healthy,
      backlog: { ...quietBacklog, backlog_photos: 7104, newest_indexed_at: "2026-10-01T00:00:00Z" },
      errors: [],
    };
    expect(
      assessCapacity(stopped, { now: NOW, aiEnabled: false, earlierBacklogPhotos: 7104 })
    ).toEqual([]);
  });

  it("says so when its own history cannot be read, instead of going quiet", () => {
    const f = assessCapacity(
      { capacity: healthy, backlog: quietBacklog, errors: [] },
      { now: NOW, historyError: "capacity_snapshots: statement timeout" }
    );
    expect(keys(f)).toEqual(["history-unreadable:warn"]);
  });

  it("does not flag a big backlog that is clearing within the week", () => {
    const f = assess(healthy, {
      backlog_photos: 300_000,
      backlog_events: 200,
      indexed_24h: 70_000,
      newest_indexed_at: "2026-10-04T17:59:00Z",
    });
    expect(f).toEqual([]);
  });
});

describe("findingsToAlert", () => {
  const f = (key: string, severity: "warn" | "critical"): Finding => ({
    key,
    severity,
    headline: key,
    detail: "",
    action: "",
  });

  it("sends a finding that has not been alerted", () => {
    expect(findingsToAlert([f("db-size", "warn")], new Map())).toHaveLength(1);
  });

  it("stays quiet about one already alerted at the same or higher severity", () => {
    expect(findingsToAlert([f("db-size", "warn")], new Map([["db-size", "warn"]]))).toEqual([]);
    expect(findingsToAlert([f("db-size", "warn")], new Map([["db-size", "critical"]]))).toEqual([]);
    expect(findingsToAlert([f("db-size", "critical")], new Map([["db-size", "critical"]]))).toEqual([]);
  });

  it("sends again when a warning becomes critical", () => {
    expect(findingsToAlert([f("db-size", "critical")], new Map([["db-size", "warn"]]))).toHaveLength(1);
  });
});

describe("Inngest executions (free plan since 2026-11-29: 50,000 a month, then everything pauses)", () => {
  const usage = (executions: number) => ({
    runs_24h: Math.floor(executions / 2),
    step_attempts_24h: executions - Math.floor(executions / 2),
    executions_24h: executions,
  });
  const run = (executions: number | null, mean?: number) =>
    assessCapacity(
      {
        capacity: healthy,
        backlog: quietBacklog,
        inngest: executions === null ? null : usage(executions),
        errors: executions === null ? ["inngest usage: Inngest Insights HTTP 403"] : [],
      },
      { now: NOW, inngestDaily: mean === undefined ? undefined : { mean, readings: 168 } }
    );

  it("says nothing at the measured cron baseline (491 on 2026-11-29)", () => {
    expect(run(491, 495)).toEqual([]);
  });

  it("warns at 70% of the month on the 7-day pace, critical at 90%", () => {
    // 35,000 / 30 = 1,167 a day; 45,000 / 30 = 1,500 a day.
    expect(keys(run(1200, 1166))).toEqual([]);
    expect(keys(run(1200, 1167))).toEqual(["inngest-executions:warn"]);
    expect(keys(run(1600, 1500))).toEqual(["inngest-executions:critical"]);
  });

  it("warns on one day that spends a tenth of the month, before the average catches up", () => {
    const f = run(5000, 1000);
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("last 24 hours");
    expect(keys(run(4999, 1000))).toEqual([]);
  });

  it("judges from today alone when there is no history", () => {
    expect(keys(run(1200))).toEqual(["inngest-executions:warn"]);
    expect(keys(run(400))).toEqual([]);
  });

  it("names the upgrade as the action", () => {
    expect(run(1600, 1500)[0].action).toMatch(/Upgrade the Inngest account to Pro/);
  });

  it("a read that failed is a finding, never a quiet zero", () => {
    const f = run(null);
    expect(keys(f)).toEqual(["inngest-unreadable:warn"]);
    expect(f[0].detail).toContain("403");
  });

  it("a snapshot without the field (database-only callers) is not a finding", () => {
    expect(assess(healthy, quietBacklog)).toEqual([]);
  });
});

describe("meanDaily", () => {
  it("averages the stored readings with the current one", () => {
    expect(meanDaily([400, 600], 500)).toEqual({ mean: 500, readings: 3 });
  });

  it("skips readings that are not counts, and accepts numeric strings", () => {
    expect(meanDaily([null, "x", -1, 1.5, "300"], 500)).toEqual({ mean: 400, readings: 2 });
  });

  it("with no history the mean is the current reading", () => {
    expect(meanDaily([], 700)).toEqual({ mean: 700, readings: 1 });
  });
});
