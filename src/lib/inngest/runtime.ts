/**
 * Crons run in PRODUCTION only.
 *
 * Why (measured 2026-11-29): Vercel preview deployments sync to Inngest branch
 * environments, and Inngest fires their crons too. A preview runs with the
 * production database and R2, so every live preview was a second copy of
 * every cron writing to production: `capacity_snapshots` holds one row per
 * hourly run and had 144 on Nov 25 and 26 instead of 24. The same is true of
 * the favorites digest (emails), the AI sweep (paid Modal work), zip cleanup
 * (R2 deletes), the SPS pull watchdog (cancels runs) and the rest. Inngest
 * documents no setting that stops a branch environment's crons, so each cron
 * handler asks this first and returns at once outside production.
 *
 * Gated on the ENVIRONMENT (VERCEL_ENV, exposed at runtime because the
 * project has autoExposeSystemEnvs on), never on the absence of something:
 * an unset VERCEL_ENV (a local `inngest dev`, whose .env.local points at
 * production too) is not production either. To run crons outside production
 * on purpose (testing a cron locally), set the override below; never set it
 * on a Vercel Preview environment.
 */
export const RUN_CRONS_OUTSIDE_PRODUCTION = "INNGEST_RUN_CRONS_OUTSIDE_PRODUCTION";

type Env = Record<string, string | undefined>;

export function isProductionRuntime(env: Env = process.env): boolean {
  return env.VERCEL_ENV === "production" || env[RUN_CRONS_OUTSIDE_PRODUCTION] === "true";
}

export interface CronSkipped {
  skipped: "non-production";
}

/**
 * Call FIRST in a cron handler, before any step:
 *   const skip = skipCronOutsideProduction("favorites-digest");
 *   if (skip) return skip;
 * Returns null in production (run normally); otherwise logs one line and
 * returns the result the run should end with.
 */
export function skipCronOutsideProduction(
  functionId: string,
  env: Env = process.env
): CronSkipped | null {
  if (isProductionRuntime(env)) return null;
  console.log(
    `[inngest] ${functionId}: skipped, not production (VERCEL_ENV=${env.VERCEL_ENV ?? "unset"}; ` +
      `set ${RUN_CRONS_OUTSIDE_PRODUCTION}=true to run it here)`
  );
  return { skipped: "non-production" };
}
