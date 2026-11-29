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
  // Behavioural, not a source scan (a review showed a scan misses crons
  // written another way): load every Inngest function, and run each one that
  // has a cron trigger as a PREVIEW would, with a step object that throws if
  // touched. A guarded handler returns the skipped result before any step.
  async function loadFunctions() {
    const { readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const found = new Map<string, { opts: { id?: string; triggers?: Array<Record<string, unknown>> }; fn: (ctx: unknown) => unknown }>();
    for (const file of readdirSync(__dirname)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) continue;
      const mod = (await import(join(__dirname, file))) as Record<string, unknown>;
      for (const [name, value] of Object.entries(mod)) {
        const v = value as { opts?: { triggers?: unknown }; fn?: unknown } | null;
        if (v && typeof v === "object" && v.opts && Array.isArray(v.opts.triggers) && typeof v.fn === "function") {
          found.set(name, v as never);
        }
      }
    }
    return found;
  }

  it("covers every function the app registers", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const route = readFileSync(join(__dirname, "../../app/api/inngest/route.ts"), "utf8");
    const list = route.match(/functions:\s*\[([^\]]*)\]/)?.[1] ?? "";
    const registered = list.split(",").map((s) => s.trim()).filter(Boolean);
    expect(registered.length).toBeGreaterThanOrEqual(22);
    const found = await loadFunctions();
    expect(registered.filter((name) => !found.has(name))).toEqual([]);
  });

  it("each cron handler returns the skipped result on a preview before touching step", async () => {
    const found = await loadFunctions();
    const step = new Proxy(
      {},
      {
        get(_t, prop) {
          throw new Error(`step.${String(prop)} was used before the guard`);
        },
      }
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv(RUN_CRONS_OUTSIDE_PRODUCTION, "");
    const crons: string[] = [];
    const failures: string[] = [];
    try {
      for (const [name, f] of found) {
        if (!(f.opts.triggers ?? []).some((t) => "cron" in t)) continue;
        crons.push(f.opts.id ?? name);
        try {
          const result = await f.fn({ step, event: { name: "inngest/scheduled.timer", data: {} }, runId: "test", attempt: 0 });
          if (JSON.stringify(result) !== JSON.stringify({ skipped: "non-production" })) {
            failures.push(`${f.opts.id}: returned ${JSON.stringify(result)}`);
          }
        } catch (err) {
          failures.push(`${f.opts.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }
    expect(crons.length).toBeGreaterThanOrEqual(9);
    expect(failures).toEqual([]);
  });
});
