/**
 * How many Inngest executions this app spent in the last 24 hours, read from
 * Inngest's own Insights API (`POST /v2/insights/query`, SQL over the `runs`
 * and `step_attempts` tables; listed in https://api-docs.inngest.com/api-specs/v2.json).
 *
 * Why (2026-11-29): the account moved from Pro to the FREE plan, which allows
 * 50,000 executions a month and PAUSES every background function at the quota,
 * crons and alarms included, until someone upgrades. The dashboard shows the
 * meter, but nobody watches a dashboard. The hourly capacity check reads this
 * and warns while there is still room (src/lib/monitoring/capacity.ts).
 *
 * What it counts, and how close that is to the bill:
 *   - Inngest bills "per function run and per step inside that run"
 *     (inngest.com/pricing, read 2026-11-29). This counts runs + step ATTEMPTS,
 *     so a retried step counts every try. If retries are not billed, this reads
 *     a little high, which is the safe direction for a warning.
 *   - Only the environment this signing key belongs to (production). A branch
 *     environment's runs are billed but not counted here.
 *   - It is a proxy until compared once against the Billing page. On
 *     2026-11-29 it read 220 runs + 271 step attempts for the 24 hours before
 *     (~15,000 a month at that pace; the cron baseline).
 *   - The free plan keeps 24 hours of history, so 24 hours is the only window
 *     every plan can answer. The 7-day pace and 30-day total are built from
 *     the hourly readings kept in `capacity_snapshots`.
 *
 * Authenticates with INNGEST_SIGNING_KEY, like rest.ts. Throws when it cannot
 * read, so the caller can say "could not look" rather than "nothing used".
 */

const INSIGHTS_URL = "https://api.inngest.com/v2/insights/query";

/** The plan the account is on, and its monthly execution allowance. */
export const INNGEST_PLAN = {
  name: "Free",
  since: "2026-11-29",
  monthlyExecutions: 50_000,
} as const;

export interface InngestUsageReading {
  runs_24h: number;
  step_attempts_24h: number;
  /** runs + step attempts: the billed unit, approximately (see header). */
  executions_24h: number;
}

const QUERY =
  "SELECT " +
  "(SELECT count() FROM runs WHERE queued_at >= now() - INTERVAL 24 HOUR) AS runs_24h, " +
  "(SELECT count() FROM step_attempts WHERE queued_at >= now() - INTERVAL 24 HOUR) AS step_attempts_24h";

interface InsightsResponse {
  data?: {
    columns?: Array<{ name?: string }>;
    rows?: Array<{ values?: unknown[] }>;
  };
}

/** Pull one named integer out of a one-row Insights result. Pure. */
export function parseUsageResponse(body: InsightsResponse): InngestUsageReading {
  const columns = body.data?.columns?.map((c) => c.name) ?? [];
  const values = body.data?.rows?.[0]?.values;
  if (!values) throw new Error("Inngest Insights returned no rows");
  const read = (name: string): number => {
    const i = columns.indexOf(name);
    if (i < 0) throw new Error(`Inngest Insights result has no ${name} column`);
    const raw = values[i];
    // A blank string would be Number("") = 0, a silent zero; only digits count.
    const v = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      throw new Error(`Inngest Insights ${name} is not a count: ${String(raw)}`);
    }
    return v;
  };
  const runs = read("runs_24h");
  const steps = read("step_attempts_24h");
  return { runs_24h: runs, step_attempts_24h: steps, executions_24h: runs + steps };
}

export async function readInngestUsage(): Promise<InngestUsageReading> {
  const key = process.env.INNGEST_SIGNING_KEY;
  if (!key) throw new Error("INNGEST_SIGNING_KEY is not set");
  const res = await fetch(INSIGHTS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "User-Agent": "pixeltrunk-capacity-check/1",
    },
    body: JSON.stringify({ query: QUERY }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Inngest Insights HTTP ${res.status}`);
  return parseUsageResponse((await res.json()) as InsightsResponse);
}
