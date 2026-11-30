/**
 * The gallery password cookie: what a guest carries after typing the right
 * password, and THE one place it is minted and checked.
 *
 * It used to hold the share id itself. That made it a bearer credential that
 * never changed: a guest who once knew the password kept access after the
 * photographer changed it, and anyone who learned a share id (it travels in
 * the favorites and activity calls) could write the cookie by hand without
 * ever knowing the password (pilot audit, 2026-11-14; closed 2026-11-29).
 *
 * Now the value is opaque and signed: `v1.<issued-at>.<HMAC>`, where the HMAC
 * (GALLERY_SESSION_SECRET) covers the share id, the share's CURRENT password
 * hash and the issue time. Three consequences, each deliberate:
 *  - Changing or clearing the password invalidates every cookie at once,
 *    because the hash is part of what was signed (each write salts afresh).
 *  - The value names nothing, so it cannot be built from a share id.
 *  - It expires server-side after GALLERY_AUTH_MAX_AGE even if a browser
 *    keeps the cookie longer.
 *
 * Fails CLOSED: no secret means nothing can be minted and nothing verifies.
 */

import { createHmac, timingSafeEqual } from "crypto";

/** Seven days, the cookie's lifetime since the gate was built. */
export const GALLERY_AUTH_MAX_AGE = 60 * 60 * 24 * 7;

/** The cookie name for a share slug. One home, so readers cannot drift. */
export function galleryAuthCookieName(slug: string): string {
  return `gallery_auth_${slug}`;
}

interface LockedShare {
  id: string;
  password_hash: string | null;
}

/**
 * A key DERIVED from the shared secret, never the secret itself. The act-as
 * cookie signs its raw payload with GALLERY_SESSION_SECRET, so signing here
 * with the same key would make a gallery cookie's payload and signature a
 * validly signed act-as value (inert today, since act-as also needs an admin
 * session, but "signed by us" must mean one thing). A derived key keeps the
 * two apart without touching the act-as cookies already in browsers.
 */
function key(): Buffer | null {
  const s = process.env.GALLERY_SESSION_SECRET;
  if (!s) return null;
  return createHmac("sha256", s).update("pixeltrunk:gallery-auth-key:v1").digest();
}

function sign(shareId: string, passwordHash: string, issuedAt: string): string | null {
  const k = key();
  if (!k) return null;
  return createHmac("sha256", k)
    .update(`gallery-auth:v1:${shareId}:${passwordHash}:${issuedAt}`)
    .digest("hex");
}

/**
 * The cookie value for a guest who just passed `share`'s password, or null
 * when the share has no password or the secret is missing (the caller must
 * refuse rather than set anything).
 */
export function mintGalleryAuthToken(share: LockedShare, now = Date.now()): string | null {
  if (!share.password_hash) return null;
  const issuedAt = Math.floor(now / 1000).toString(36);
  const mac = sign(share.id, share.password_hash, issuedAt);
  return mac ? `v1.${issuedAt}.${mac}` : null;
}

/**
 * May this request see `share`? True when the share has no password; else
 * only for a cookie minted for this share under its current password hash,
 * within its lifetime. Any malformed, foreign, stale or legacy (bare share id)
 * value is false.
 */
export function isGalleryUnlocked(
  cookieValue: string | null | undefined,
  share: LockedShare,
  now = Date.now()
): boolean {
  if (!share.password_hash) return true;
  if (!cookieValue) return false;
  const parts = cookieValue.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, issuedAt, given] = parts;
  if (!/^[0-9a-z]{1,12}$/.test(issuedAt) || !/^[0-9a-f]{64}$/.test(given)) return false;
  const issuedMs = parseInt(issuedAt, 36) * 1000;
  if (!Number.isFinite(issuedMs)) return false;
  // A small allowance for clock skew between serverless instances.
  if (issuedMs > now + 60_000) return false;
  if (now - issuedMs > GALLERY_AUTH_MAX_AGE * 1000) return false;
  const expected = sign(share.id, share.password_hash, issuedAt);
  if (!expected) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
