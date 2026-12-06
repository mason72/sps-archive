/**
 * The Books integration's gate: a shared secret in `X-Books-Key`, compared in
 * constant time against `BOOKS_INTEGRATION_KEY`. Same shape as the Scout gate
 * (`scout-integration/auth.ts`), with its own header and its own key so that
 * one caller's secret never opens the other's routes.
 *
 * Two different failures, two different codes, because they have two different
 * fixes:
 *  - 503: THIS server has no key configured. Nothing Books sends can fix it,
 *    and it must never read as "open" (a missing env var is an outage, not a
 *    pass).
 *  - 401: the key is missing or wrong. Books' config is the thing to look at.
 *
 * The proxy lists /api/integrations/books/ as public (no session), so this
 * check is the ONLY thing standing in front of those routes. Every handler
 * calls `requireBooksKey` first.
 */
import { NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/shares/hash";

export const BOOKS_KEY_HEADER = "x-books-key";

/** Every answer from a Books route, refusals included, is for one caller only. */
export const BOOKS_NO_STORE = { "Cache-Control": "private, no-store" } as const;

export type BooksKeyVerdict =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

/** Pure: the decision, given the header value and the configured key. */
export function checkBooksKey(
  presented: string | null | undefined,
  configured: string | null | undefined
): BooksKeyVerdict {
  if (!configured) {
    return {
      ok: false,
      status: 503,
      error: "Books integration is not configured on this server (BOOKS_INTEGRATION_KEY is unset).",
    };
  }
  if (!presented) {
    return { ok: false, status: 401, error: "Missing X-Books-Key header." };
  }
  if (!timingSafeEqualStr(presented, configured)) {
    return { ok: false, status: 401, error: "Invalid X-Books-Key." };
  }
  return { ok: true };
}

/** Route helper: a response to return when the request is refused, else null. */
export function requireBooksKey(request: Request): NextResponse | null {
  const verdict = checkBooksKey(
    request.headers.get(BOOKS_KEY_HEADER),
    process.env.BOOKS_INTEGRATION_KEY
  );
  if (verdict.ok) return null;
  return NextResponse.json(
    { error: verdict.error },
    { status: verdict.status, headers: BOOKS_NO_STORE }
  );
}
