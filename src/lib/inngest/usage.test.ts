import { describe, expect, it } from "vitest";
import { parseUsageResponse } from "./usage";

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
