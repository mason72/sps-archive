/**
 * Where to send someone after sign-in, from a `?redirect=` or `?next=` value
 * that anyone can put in a link. Only a same-origin path is allowed; anything
 * else becomes `fallback`.
 *
 * Why each rule (2026-11-29; the login page used the raw value, and the auth
 * callback's guard stopped "//evil.com" but not the two below):
 *   - must start with ONE "/": "https://evil.com", "javascript:..." and
 *     "//evil.com" (protocol-relative) all leave the site;
 *   - no backslash: browsers read "\" as "/" in http(s) URLs, so "/\evil.com"
 *     resolves to https://evil.com/;
 *   - no control characters: the URL parser drops tab and newline, so
 *     "/\t/evil.com" becomes "//evil.com";
 *   - and, as the last word, the value must resolve to the same origin, to a
 *     path that does not itself start with "//" ("/..//evil.com" would).
 */
const PROBE_ORIGIN = "https://pixeltrunk.invalid";

export function safeRedirectPath(raw: string | null | undefined, fallback = "/"): string {
  if (!raw) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  try {
    const url = new URL(raw, PROBE_ORIGIN);
    if (url.origin !== PROBE_ORIGIN) return fallback;
    // Dot segments can resolve to a path that starts with "//" ("/..//evil.com").
    if (url.pathname.startsWith("//")) return fallback;
  } catch {
    return fallback;
  }
  return raw;
}
