import { describe, expect, it } from "vitest";
import {
  assessCapacity,
  computeSizeFor,
  findingsToAlert,
  inAppSince,
  judgeInngestBill,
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
describe("Inngest: the month is judged from what Inngest BILLED, not from the app's own count", () => {
  // Mid-December: 15 days of the billing month gone, 16 to go.
  const now = new Date("2026-12-16T00:00:00Z");
  const billed = (executions: number, executionsLimit: number | null = 50_000) => ({
    executions,
    executionsLimit,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2027-01-01T00:00:00Z",
  });
  const counted = (executions: number) => ({
    runs_24h: Math.floor(executions / 2),
    step_attempts_24h: executions - Math.floor(executions / 2),
    executions_24h: executions,
  });
  /** A full history at a steady daily count, and the same count over the month so far. */
  const steady = (perDay: number, daysIn = 15) => ({
    inngestHistory: { mean7d: perDay, readings7d: 168, total30d: perDay * 30, hours30d: 720 },
    inngestPeriodInApp: { total: perDay * daysIn, hours: daysIn * 24 },
  });
  const run = (
    inngest: ReturnType<typeof counted> | null,
    inngestBilled: ReturnType<typeof billed> | null | undefined,
    options: Partial<ReturnType<typeof steady>> = {},
    errors: string[] = [],
    at = now
  ) =>
    assessCapacity(
      { capacity: healthy, backlog: quietBacklog, inngest, inngestBilled, errors },
      { now: at, ...options }
    );

  it("the card's case: the app counts a quiet 500 a day while the bill is at 72% of the month", () => {
    // Two days of the month left, so the forecast adds little and the billed total decides.
    const late = new Date("2026-12-30T00:00:00Z");
    // The app's count alone sees nothing to say (this is the old behavior)...
    expect(keys(run(counted(500), undefined, steady(500, 29), [], late))).toEqual([]);
    // ...the bill does.
    const f = run(counted(500), billed(36_000), steady(500, 29), [], late);
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("Inngest has billed 36,000 executions so far this month, 72%");
    expect(keys(run(counted(500), billed(45_000), steady(500, 29), [], late))).toEqual([
      "inngest-executions:critical",
    ]);
  });

  it("72% billed by mid-month is critical: at that rate the month ends past the quota", () => {
    // 36,000 + 16 days x 500 counted x 2 = 52,000.
    const f = run(counted(500), billed(36_000), steady(500));
    expect(keys(f)).toEqual(["inngest-executions:critical"]);
    expect(f[0].headline).toContain("on course for about 52,000");
  });

  it("says nothing when the bill and the count are both at the baseline", () => {
    // 15 days at ~1,000 billed a day (twice the count, as measured 2026-11-30).
    expect(run(counted(491), billed(15_000), steady(495))).toEqual([]);
  });

  it("forecasts the month: billed so far plus the days left at the 7-day rate, doubled", () => {
    // 20,000 + 16 days x 600 x 2 = 39,200 = 78%. With the count undoubled it would be 59%.
    const f = run(counted(600), billed(20_000), steady(600));
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("on course for about 39,200 Inngest executions this month");
    // The measured ratio is reported (20,000 billed / 9,000 counted), not used.
    expect(f[0].detail).toContain("billed 2.22 for each execution the app counted");
  });

  it("the 24-hour rule is doubled too, and says so: 2,600 counted is a tenth of the month", () => {
    expect(keys(run(counted(2600), undefined, steady(500)))).toEqual([]);
    const f = run(counted(2600), billed(15_000), steady(500));
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain(
      "used about 5,200 Inngest executions in the last 24 hours (2,600 counted, doubled)"
    );
  });

  it("a burst in the last hour does not inflate the forecast (the bill sees it before the count does)", () => {
    // Dec 5 00:00: four days at 500 counted / 1,000 billed, then a 1,500-execution
    // job in the final hour, billed at once. Billed 7,000 against a rolling count
    // that has barely moved is a ratio of 3.4; scaling by it forecast 106%.
    const at = new Date("2026-12-05T00:00:00Z");
    const f = run(
      counted(2000),
      billed(7000),
      {
        inngestHistory: { mean7d: 509, readings7d: 97, total30d: 2083, hours30d: 97 },
        inngestPeriodInApp: { total: 2083, hours: 97 },
      },
      [],
      at
    );
    // 7,000 + 27 x 509 x 2 = 34,486 (69%); the day is 4,000 (8%).
    expect(f).toEqual([]);
  });

  it("follows the allowance Inngest reports, and does not call a bigger plan Free", () => {
    expect(run(counted(500), billed(36_000, 1_000_000), steady(500))).toEqual([]);
    const f = run(counted(500), billed(750_000, 1_000_000), steady(500));
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("75% of the plan's 1,000,000");
    expect(f[0].headline).not.toContain("Free");
    expect(f[0].action).not.toMatch(/Upgrade the Inngest account to Pro/);
  });

  it("a bill that cannot be read is a finding, and the month is judged from the count, doubled", () => {
    const errors = ["inngest billed: Inngest account usage HTTP 401"];
    // At the baseline: say the bill is unreadable, and nothing else.
    const quiet = run(counted(491), null, steady(495), errors);
    expect(keys(quiet)).toEqual(["inngest-billing-unreadable:warn"]);
    expect(quiet[0].detail).toContain("401");
    expect(quiet[0].action).toContain("doubled");
    // 600 a day: 18,000 a month as counted (36%), 36,000 doubled (72%).
    expect(keys(run(counted(600), undefined, steady(600)))).toEqual([]);
    const f = run(counted(600), null, steady(600), errors);
    expect(keys(f)).toEqual(["inngest-billing-unreadable:warn", "inngest-executions:warn"]);
    expect(f[1].headline).toContain("used about 36,000 Inngest executions in 30 days");
  });

  it("a bill far under the app's own count is not believed: a zero cannot quiet the alarm", () => {
    // 700 counted a day for 15 days is 10,500. The bill covers every environment.
    const zero = run(counted(700), billed(0), steady(700));
    expect(keys(zero)).toEqual(["inngest-billing-unreadable:warn", "inngest-executions:warn"]);
    expect(zero[0].headline).toContain("looks wrong");
    expect(zero[0].detail).toContain("says 0 billed since 2026-12-01");
    expect(zero[0].detail).toContain("counted about 10,500");
    // Judged as if there were no bill: 30 days x 700 x 2 = 42,000.
    expect(zero[1].headline).toContain("used about 42,000 Inngest executions in 30 days");
    expect(keys(run(counted(700), billed(3000), steady(700)))).toEqual([
      "inngest-billing-unreadable:warn",
      "inngest-executions:warn",
    ]);
    // Over half of the count is a bill (it can lag): believed.
    expect(run(counted(700), billed(6000), steady(700))).toEqual([]);
  });

  it("in the first 3 days of a month there is too little to check the bill against, so it is believed", () => {
    const early = new Date("2026-12-03T00:00:00Z");
    const f = run(
      counted(495),
      billed(0),
      {
        inngestHistory: { mean7d: 495, readings7d: 168, total30d: 14_850, hours30d: 720 },
        inngestPeriodInApp: { total: 990, hours: 48 },
      },
      [],
      early
    );
    expect(f).toEqual([]);
  });

  it("still judges the bill when the app's own count cannot be read, and claims no doubling", () => {
    const f = run(null, billed(40_000), {}, ["inngest usage: Inngest Insights HTTP 403"]);
    expect(keys(f)).toEqual(["inngest-unreadable:warn", "inngest-executions:warn"]);
    expect(f[1].headline).toContain("Inngest has billed 40,000");
    expect(f[1].detail).not.toContain("doubled");
    expect(keys(run(null, billed(10_000), {}, ["inngest usage: x"]))).toEqual(["inngest-unreadable:warn"]);
  });

  it("neither reading is two findings, no verdict, and says nothing is watching", () => {
    const f = run(null, null, {}, ["inngest usage: a", "inngest billed: b"]);
    expect(keys(f)).toEqual(["inngest-billing-unreadable:warn", "inngest-unreadable:warn"]);
    expect(f[0].detail).toBe("inngest billed: b");
    expect(f[0].action).toContain("nothing is watching the quota");
    expect(f[0].action).not.toContain("doubled");
    expect(f[1].detail).toBe("inngest usage: a");
  });

  it("a bill read just after the month ended (it lags) forecasts nothing extra and prints real numbers", () => {
    const after = new Date("2027-01-01T00:30:00Z");
    const f = run(counted(500), billed(40_000), steady(500, 31), [], after);
    expect(keys(f)).toEqual(["inngest-executions:warn"]);
    expect(f[0].headline).toContain("40,000 executions so far this month, 80%");
    expect(f[0].headline + f[0].detail).not.toMatch(/NaN|Infinity/);
  });
});

describe("judgeInngestBill", () => {
  const now = new Date("2026-12-16T00:00:00Z");
  const billed = (executions: number) => ({
    executions,
    executionsLimit: 50_000,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2027-01-01T00:00:00Z",
  });

  it("no reading taken, and a failed read, are different states", () => {
    expect(judgeInngestBill(undefined, null, now)).toEqual({ state: "absent", billed: null, ratio: null });
    expect(judgeInngestBill(null, { total: 7500, hours: 360 }, now)).toEqual({
      state: "unreadable",
      billed: null,
      ratio: null,
    });
  });

  it("reports billed per counted execution over the billing month", () => {
    const b = billed(30_863);
    expect(judgeInngestBill(b, { total: 15_000, hours: 360 }, now)).toEqual({
      state: "ok",
      billed: b,
      ratio: 30_863 / 15_000,
    });
  });

  it("does not believe a bill under half of the app's own count", () => {
    expect(judgeInngestBill(billed(3749), { total: 7500, hours: 360 }, now)).toEqual({
      state: "implausible",
      billed: null,
      ratio: 3749 / 7500,
    });
    expect(judgeInngestBill(billed(3750), { total: 7500, hours: 360 }, now).state).toBe("ok");
  });

  it("makes no comparison until the month has 3 days of readings", () => {
    const b = billed(0);
    const at71 = new Date("2026-12-03T23:00:00Z");
    expect(judgeInngestBill(b, { total: 1500, hours: 71 }, at71)).toEqual({ state: "ok", billed: b, ratio: null });
    expect(judgeInngestBill(b, { total: 1500, hours: 72 }, new Date("2026-12-04T00:00:00Z")).state).toBe(
      "implausible"
    );
  });

  it("makes no comparison when over a tenth of the month's readings are missing, or there is no count", () => {
    const b = billed(100);
    // 360 hours gone, 300 read: the count itself is short, so it proves nothing.
    expect(judgeInngestBill(b, { total: 6000, hours: 300 }, now).state).toBe("ok");
    expect(judgeInngestBill(b, { total: 6000, hours: 324 }, now).state).toBe("implausible");
    expect(judgeInngestBill(b, null, now)).toEqual({ state: "ok", billed: b, ratio: null });
    expect(judgeInngestBill(b, { total: 0, hours: 360 }, now)).toEqual({ state: "ok", billed: b, ratio: null });
  });
});

describe("inAppSince", () => {
  const since = new Date("2026-12-01T00:00:00Z");

  it("counts only the hours from the start of the billing month, one reading per hour", () => {
    const now = new Date("2026-12-03T10:30:00Z");
    const at = (iso: string) => ({ taken_at: iso, executions: 480 });
    const rows = [
      at("2026-11-30T23:20:00Z"), // last month
      at("2026-12-01T00:20:00Z"),
      at("2026-12-01T00:40:00Z"), // same hour: counted once
      at("2026-12-02T05:20:00Z"),
    ];
    // Three hours read. Only the two taken a full day into the month are summed
    // (Dec 2 05:00 and now), plus half of the newest for the last day.
    expect(inAppSince(rows, 480, now, since)).toEqual({ total: (480 * 2) / 24 + 240, hours: 3 });
  });

  it("a heavy last day of the previous month does not leak into this month's count", () => {
    // 20,000 executions on Nov 30, then 500 a day. The first 24 readings of
    // December are rolling counts that still hold Nov 30, falling from 20,500
    // to 500. Three days in, December itself spent about 1,500.
    const now = new Date("2026-12-04T00:30:00Z");
    const rows = [];
    for (let k = 0; k < 72; k++) {
      const reading = k < 24 ? Math.round(20_500 - (k * 20_000) / 24) : 500;
      rows.push({
        taken_at: new Date(since.getTime() + k * 3_600_000 + 20 * 60_000).toISOString(),
        executions: reading,
      });
    }
    const { total, hours } = inAppSince(rows, 500, now, since);
    expect(hours).toBe(73);
    // The plain sum / 24 would say 11,938.
    expect(total).toBeGreaterThan(1000);
    expect(total).toBeLessThan(1600);
  });

  it("nor does a bulk job in the last HOUR of the previous month, which stays in 23 readings", () => {
    // 20,000 executions between 23:00 and 24:00 on Nov 30, then 500 a day.
    // Taking half of the first reading off left about 10,700 here, and an
    // honest bill of 3,000 was then called implausible.
    const now = new Date("2026-12-04T00:30:00Z");
    const rows = [];
    for (let k = 0; k < 72; k++) {
      rows.push({
        taken_at: new Date(since.getTime() + k * 3_600_000 + 20 * 60_000).toISOString(),
        executions: k < 23 ? 20_500 : 500,
      });
    }
    const period = inAppSince(rows, 500, now, since);
    expect(period.total).toBeLessThan(1600);
    const bill = {
      executions: 3000,
      executionsLimit: 50_000,
      periodStart: "2026-12-01T00:00:00Z",
      periodEnd: "2027-01-01T00:00:00Z",
    };
    expect(judgeInngestBill(bill, period, now).state).toBe("ok");
  });

  it("in the first day of a month it is half of the newest reading, whatever last month left behind", () => {
    const now = new Date("2026-12-01T01:30:00Z");
    const rows = [{ taken_at: "2026-12-01T00:20:00Z", executions: 20_000 }];
    expect(inAppSince(rows, 10, now, since)).toEqual({ total: 5, hours: 2 });
  });
});
