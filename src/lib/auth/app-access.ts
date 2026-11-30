/**
 * Who may use the app: THE membership gate for invited signups (2026-11-29,
 * lesson 214). A leaf module with no imports, because the request gate
 * (src/proxy.ts) and getAuthUser both call it.
 *
 * Why a gate and not deletes: an account made by the invited-signup flow
 * exists from the first /signup submit, and opening its emailed link CONFIRMS
 * it and hands out a session, before anyone has checked that the invite still
 * stands. Two reviews showed that every "delete the account on revoke" scheme
 * leaks (a page a client can skip, Supabase's own public recovery endpoints, a
 * delete that a foreign key or a race can stop). So access is decided on every
 * request from a fact only the server can write:
 *
 *  - `invited_at` set = the account came from the invite flow (Supabase stamps
 *    it on every account `generateLink({type: "invite"})` creates; measured:
 *    0 of the 3 older accounts have it, so they are never gated);
 *  - `app_metadata.pt_joined === true` = /api/auth/signup/complete saw a
 *    confirmed email AND a standing invite, stamped `allowed_signups.joined_at`,
 *    then set this. `app_metadata` is writable only with the service key.
 *
 * An invite-flow account without the claim is signed in but has no access:
 * the proxy sends its pages to /signup/confirm and its API calls get 403, and
 * getAuthUser refuses it. Revoking an unused invite therefore needs no account
 * action at all: without a standing invite the claim is never granted.
 * `getUser()` reads app_metadata fresh from the auth server on every request.
 */

export const JOINED_CLAIM = "pt_joined";

export function hasAppAccess(
  user: { invited_at?: string | null; app_metadata?: Record<string, unknown> | null } | null | undefined
): boolean {
  if (!user) return false;
  if (!user.invited_at) return true;
  return user.app_metadata?.[JOINED_CLAIM] === true;
}
