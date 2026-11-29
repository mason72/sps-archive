import { describe, expect, it, vi } from "vitest";
import {
  isProductionRuntime,
  RUN_CRONS_OUTSIDE_PRODUCTION,
  skipCronOutsideProduction,
} from "./runtime";

describe("isProductionRuntime", () => {
  it("is true only on Vercel production", () => {
    expect(isProductionRuntime({ VERCEL_ENV: "production" })).toBe(true);
    expect(isProductionRuntime({ VERCEL_ENV: "preview" })).toBe(false);
    expect(isProductionRuntime({ VERCEL_ENV: "development" })).toBe(false);
  });

  it("an unset VERCEL_ENV is NOT production (a local inngest dev points at the real database)", () => {
    expect(isProductionRuntime({})).toBe(false);
    expect(isProductionRuntime({ VERCEL_ENV: "" })).toBe(false);
  });

  it("the override turns it on, and only the exact value does", () => {
    expect(isProductionRuntime({ [RUN_CRONS_OUTSIDE_PRODUCTION]: "true" })).toBe(true);
    expect(isProductionRuntime({ VERCEL_ENV: "preview", [RUN_CRONS_OUTSIDE_PRODUCTION]: "true" })).toBe(true);
    expect(isProductionRuntime({ [RUN_CRONS_OUTSIDE_PRODUCTION]: "1" })).toBe(false);
    expect(isProductionRuntime({ [RUN_CRONS_OUTSIDE_PRODUCTION]: "false" })).toBe(false);
  });
});

describe("skipCronOutsideProduction", () => {
  it("returns null in production and logs nothing", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(skipCronOutsideProduction("capacity-check", { VERCEL_ENV: "production" })).toBeNull();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("on a preview returns the skipped result with one log line naming the function", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(skipCronOutsideProduction("capacity-check", { VERCEL_ENV: "preview" })).toEqual({
      skipped: "non-production",
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain("capacity-check");
    expect(String(log.mock.calls[0][0])).toContain("VERCEL_ENV=preview");
    log.mockRestore();
  });
});

describe("every cron handler is guarded", () => {
  // A source scan, so a NEW cron that forgets the guard fails here, not in a
  // preview that quietly writes to production.
  it("calls skipCronOutsideProduction first in each function with a cron trigger", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(__dirname);
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const crons: string[] = [];
    const unguarded: string[] = [];
    for (const file of files) {
      const src = readFileSync(join(dir, file), "utf8");
      const blocks = src.split("inngest.createFunction(").slice(1);
      for (const block of blocks) {
        // The trigger list ends where the handler begins.
        const handlerAt = block.search(/\n  async \(\{[^}]*\}\) => \{\n/);
        if (handlerAt < 0) continue;
        const head = block.slice(0, handlerAt);
        if (!/\bcron:\s*"/.test(head)) continue;
        const id = head.match(/id:\s*"([^"]+)"/)?.[1] ?? `${file}?`;
        crons.push(id);
        const body = block.slice(handlerAt).split("\n").slice(2, 4).join("\n");
        if (!body.includes(`skipCronOutsideProduction("${id}")`)) unguarded.push(id);
      }
    }
    expect(crons.length).toBeGreaterThanOrEqual(9);
    expect(unguarded).toEqual([]);
  });
});
