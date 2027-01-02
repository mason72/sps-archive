import { describe, expect, it } from "vitest";
import { parseAccountUsageResponse, parseUsageResponse } from "./usage";

/** The shape the Insights API returned on 2026-11-29 for this query. */
const real = {
  data: {
    columns: [
      { name: "runs_24h", type: "NUMBER" },
      { name: "step_attempts_24h", type: "NUMBER" },
    ],
    rows: [{ values: [220, 271] }],
  },
};

describe("parseUsageResponse", () => {
  it("reads runs and step attempts and adds them", () => {
    expect(parseUsageResponse(real)).toEqual({
      runs_24h: 220,
      step_attempts_24h: 271,
      executions_24h: 491,
    });
  });

  it("finds columns by name, not position", () => {
    const swapped = {
      data: {
        columns: [{ name: "step_attempts_24h" }, { name: "runs_24h" }],
        rows: [{ values: ["271", "220"] }],
      },
    };
    expect(parseUsageResponse(swapped).executions_24h).toBe(491);
  });

  it("throws rather than reading zero when the answer is missing or not a count", () => {
    expect(() => parseUsageResponse({})).toThrow(/no rows/);
    expect(() => parseUsageResponse({ data: { columns: [], rows: [{ values: [] }] } })).toThrow(/no runs_24h/);
    expect(() =>
      parseUsageResponse({ data: { columns: real.data.columns, rows: [{ values: [null, 3] }] } })
    ).toThrow(/not a count/);
    expect(() =>
      parseUsageResponse({ data: { columns: real.data.columns, rows: [{ values: [Number.NaN, 3] }] } })
    ).toThrow(/not a count/);
    expect(() =>
      parseUsageResponse({ data: { columns: real.data.columns, rows: [{ values: ["", 3] }] } })
    ).toThrow(/not a count/);
  });
});

/**
 * The example in Inngest's API spec for GET /v2/account/usage (read
 * 2027-01-02): int64 values arrive as strings, under `data`.
 */
const billedExample = {
  data: {
    executionCap: { enforced: true, limit: "50000" },
    executions: "12500",
    executionsLimit: "50000",
    limits: { concurrentSteps: "5", workers: "3" },
    periodEnd: "2026-12-01T00:00:00Z",
    periodStart: "2026-11-01T00:00:00Z",
    seats: { limit: "5", used: "2" },
  },
  metadata: { fetchedAt: "2026-11-16T12:00:00Z" },
};

describe("parseAccountUsageResponse", () => {
  it("reads the billed count, the allowance and the period", () => {
    expect(parseAccountUsageResponse(billedExample)).toEqual({
      executions: 12_500,
      executionsLimit: 50_000,
      periodStart: "2026-11-01T00:00:00Z",
      periodEnd: "2026-12-01T00:00:00Z",
    });
  });

  it("an account with no allowance (unlimited) has a null limit, not zero", () => {
    const data = { ...billedExample.data, executionsLimit: undefined };
    expect(parseAccountUsageResponse({ data }).executionsLimit).toBeNull();
  });

  it("throws rather than reading zero billed when the count is missing or not a count", () => {
    const withExecutions = (executions: unknown) => ({ data: { ...billedExample.data, executions } });
    expect(() => parseAccountUsageResponse({})).toThrow(/no data/);
    expect(() => parseAccountUsageResponse(withExecutions(undefined))).toThrow(/not a count/);
    expect(() => parseAccountUsageResponse(withExecutions(""))).toThrow(/not a count/);
    expect(() => parseAccountUsageResponse(withExecutions("12.5"))).toThrow(/not a count/);
    expect(() => parseAccountUsageResponse(withExecutions(-1))).toThrow(/not a count/);
    expect(() =>
      parseAccountUsageResponse({ data: { ...billedExample.data, executionsLimit: "lots" } })
    ).toThrow(/executionsLimit is not a count/);
  });

  it("throws on a period it cannot place in time", () => {
    expect(() =>
      parseAccountUsageResponse({ data: { ...billedExample.data, periodStart: "soon" } })
    ).toThrow(/periodStart is not a date/);
    expect(() =>
      parseAccountUsageResponse({
        data: { ...billedExample.data, periodEnd: billedExample.data.periodStart },
      })
    ).toThrow(/period is empty/);
  });
});

describe("parseAccountUsageResponse: an allowance of zero", () => {
  it("throws, because every share of zero is NaN or Infinity and the check would go quiet", () => {
    expect(() =>
      parseAccountUsageResponse({ data: { ...billedExample.data, executionsLimit: "0" } })
    ).toThrow(/executionsLimit is zero/);
  });
});
