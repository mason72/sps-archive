import { describe, expect, it } from "vitest";
import {
  assessCapacity,
  computeSizeFor,
  findingsToAlert,
  readsInngestUsage,
  summarizeInngestHistory,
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
  const run = (
    executions: number | null,
    history?: { mean7d: number; total30d?: number }
  ) =>
    assessCapacity(
      {
        capacity: healthy,
        backlog: quietBacklog,
        inngest: executions === null ? null : usage(executions),
        errors: executions === null ? ["inngest usage: Inngest Insights HTTP 403"] : [],
      },
      {
        now: NOW,
        inngestHistory: history && {
          mean7d: history.mean7d,
          readings7d: 168,
          total30d: history.total30d ?? history.mean7d * 30,
          hours30d: 720,
        },
      }
    );

  it("says nothing at the measured cron baseline (491 on 2026-11-29)", () => {
    expect(run(491, { mean7d: 495 })).toEqual([]);
  });

  it("warns at 70% of the month on the 7-day pace, critical at 90%", () => {
    // 35,000 / 30 = 1,167 a day; 45,000 / 30 = 1,500 a day.
    expect(keys(run(1200, { mean7d: 1166, total30d: 15_000 }))).toEqual([]);
    expect(keys(run(1200, { mean7d: 1167, total30d: 15_000 }))).toEqual(["inngest-executions:warn"]);
    expect(keys(run(1600, { mean7d: 1500, total30d: 15_000 }))).toEqual(["inngest-executions:critical"]);
  });

  it("remembers a big week after it ends: the 30-day total alone warns, then goes critical", () => {
    // Review scenario: 40,000 spent early in the month, the 7-day pace back at baseline.
    const f = run(500, { mean7d: 500, total30d: 40_000 });
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("in 30 days");
    expect(keys(run(500, { mean7d: 500, total30d: 45_000 }))).toEqual(["inngest-executions:critical"]);
  });

  it("warns on one day that spends a tenth of the month, critical at three tenths", () => {
    const f = run(5000, { mean7d: 1000, total30d: 15_000 });
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("last 24 hours");
    expect(keys(run(4999, { mean7d: 1000, total30d: 15_000 }))).toEqual([]);
    expect(keys(run(15_000, { mean7d: 1000, total30d: 15_000 }))).toEqual(["inngest-executions:critical"]);
  });

  it("judges from today alone when there is no history", () => {
    expect(keys(run(5000))).toEqual(["inngest-executions:warn"]);
    expect(keys(run(400))).toEqual([]);
  });

  it("claims no pace until there are 3 days of hourly readings", () => {
    const thin = (readings7d: number) =>
      assessCapacity(
        { capacity: healthy, backlog: quietBacklog, inngest: usage(1200), errors: [] },
        { now: NOW, inngestHistory: { mean7d: 1200, readings7d, total30d: 1200, hours30d: readings7d } }
      );
    expect(keys(thin(1))).toEqual([]);
    expect(keys(thin(71))).toEqual([]);
    expect(keys(thin(72))).toEqual(["inngest-executions:warn"]);
  });

  it("the headline names the reading that made it critical", () => {
    // 30 days at 75% (a warning) and the last day at 35% of the month (critical).
    const f = run(17_500, { mean7d: 1000, total30d: 37_500 });
    expect(keys(f)).toEqual(["inngest-executions:critical"]);
    expect(f[0].headline).toContain("last 24 hours");
  });

  it("names the upgrade as the action", () => {
    expect(run(1600, { mean7d: 1500 })[0].action).toMatch(/Upgrade the Inngest account to Pro/);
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

describe("summarizeInngestHistory", () => {
  const now = new Date("2026-11-29T22:30:00Z");
  const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();

  it("averages the last 7 days and sums 30 days of hourly readings / 24", () => {
    const rows = [
      { taken_at: at(1), executions: 400 },
      { taken_at: at(2), executions: 600 },
      { taken_at: at(200), executions: 2400 }, // older than 7 days, inside 30
    ];
    expect(summarizeInngestHistory(rows, 500, now)).toEqual({
      mean7d: 500,
      readings7d: 3,
      total30d: (500 + 400 + 600 + 2400) / 24,
      hours30d: 4,
    });
  });

  it("keeps the HIGHEST reading in an hour, so a preview's 0 cannot hide production's count", () => {
    // Measured 2026-11-29: production wrote 491 at :23:04, a preview wrote 0 at :23:08.
    const rows = [
      { taken_at: at(1), executions: 0 },
      { taken_at: at(1.05), executions: 491 },
    ];
    const h = summarizeInngestHistory(rows, 491, now);
    expect(h.mean7d).toBe(491);
    // And the current reading does not lose to a stored 0 in its own hour.
    expect(summarizeInngestHistory([{ taken_at: at(0.1), executions: 0 }], 491, now).mean7d).toBe(491);
  });

  it("keeps one reading per hour, so a doubled cron does not double the total", () => {
    const rows = [
      { taken_at: at(1), executions: 480 },
      { taken_at: at(1.1), executions: 480 },
    ];
    const h = summarizeInngestHistory(rows, 480, now);
    expect(h.hours30d).toBe(2);
    expect(h.total30d).toBe(40);
  });

  it("skips values that are not counts, blank strings included, and drops readings past 30 days", () => {
    const rows = [
      { taken_at: at(1), executions: null },
      { taken_at: at(2), executions: "" },
      { taken_at: at(3), executions: -1 },
      { taken_at: at(4), executions: 1.5 },
      { taken_at: at(5), executions: "300" },
      { taken_at: at(800), executions: 9999 },
      { taken_at: "not a date", executions: 5 },
    ];
    expect(summarizeInngestHistory(rows, 500, now)).toEqual({
      mean7d: 400,
      readings7d: 2,
      total30d: 800 / 24,
      hours30d: 2,
    });
  });

  it("with no history it is the current reading", () => {
    expect(summarizeInngestHistory([], 700, now)).toEqual({
      mean7d: 700,
      readings7d: 1,
      total30d: 700 / 24,
      hours30d: 1,
    });
  });
});

describe("readsInngestUsage", () => {
  it("production and local runs read; a preview deployment does not", () => {
    expect(readsInngestUsage("production")).toBe(true);
    expect(readsInngestUsage(undefined)).toBe(true);
    expect(readsInngestUsage("")).toBe(true);
    expect(readsInngestUsage("preview")).toBe(false);
    expect(readsInngestUsage("development")).toBe(false);
  });
});
