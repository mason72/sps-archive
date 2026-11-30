/**
 * Signed download links served from OUR domain (files.pixeltrunk.com).
 *
 * Why this exists: presigned R2 links live on `*.r2.cloudflarestorage.com`,
 * which corporate web filters (Zscaler and friends) file under "FileHost" and
 * block. A guest on a work network could download a small gallery (streamed
 * by app.pixeltrunk.com) and never a large one (built into R2 and handed over
 * as a presigned link). Found 2026-11-30 from a client's Zscaler block page.
 *
 * The Worker in `workers/files/` holds an R2 binding to the bucket and serves
 * a key only when the link's HMAC checks out and it has not expired. This
 * file is the ONE definition of the link format: the app signs with it and
 * the Worker verifies with it (wrangler bundles this file into the Worker),
 * so the two can never disagree about what a valid link is.
 *
 * Runtime-neutral on purpose: Web Crypto + TextEncoder only, no Node APIs,
 * because the same code runs on Vercel and in a Cloudflare Worker.
 */

/** Path prefix the Worker answers on. */
export const FILE_LINK_PATH = "/f/";

/**
 * Only these key prefixes may be served, whatever the signature says. The
 * signer refuses anything else too, so a link for a key outside them can
 * never be minted, and a leaked secret still cannot reach other prefixes.
 * zips/   = built gallery ZIPs (build-share-zip.ts)
 * events/ = per-event originals, display copies and thumbnails
 */
export const FILE_LINK_PREFIXES = ["zips/", "events/"] as const;

/** Bump when the signed message changes; old links then fail closed. */
const VERSION = "v1";

const enc = new TextEncoder();

function message(key: string, exp: number, filename: string): Uint8Array {
  // Newline-separated: a key cannot contain "\n" (isServableKey), and the
  // expiry is digits, so no two (key, exp, filename) triples share a message.
  return enc.encode(`pt-file-link:${VERSION}\n${key}\n${exp}\n${filename}`);
}

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage]
  );
}

function toBase64Url(bytes: ArrayBuffer): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** A key the Worker may serve: an allowed prefix, no traversal, no blanks. */
export function isServableKey(key: string): boolean {
  if (!FILE_LINK_PREFIXES.some((p) => key.startsWith(p))) return false;
  if (/[\x00-\x1f\x7f\\]/.test(key)) return false;
  const parts = key.split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

/** Secrets shorter than this are refused: a typo'd env var must not sign. */
const MIN_SECRET_LENGTH = 32;

export interface SignFileLinkInput {
  /** e.g. "https://files.pixeltrunk.com" (no trailing slash needed). */
  baseUrl: string;
  secret: string;
  key: string;
  /** Unix seconds at which the link stops working. */
  expiresAt: number;
  /** Save-as name. Present = attachment; absent = inline. */
  filename?: string;
}

export async function signFileLink(input: SignFileLinkInput): Promise<string> {
  const { baseUrl, key, expiresAt, filename = "" } = input;
  const secret = input.secret.trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error("file-link: signing secret is too short");
  }
  if (!isServableKey(key)) {
    throw new Error("file-link: key is outside the servable prefixes");
  }
  if (!Number.isInteger(expiresAt) || expiresAt <= 0) {
    throw new Error("file-link: expiresAt must be whole unix seconds");
  }
  const sig = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret, "sign"),
    message(key, expiresAt, filename) as BufferSource
  );
  const path = key.split("/").map(encodeURIComponent).join("/");
  const qs = new URLSearchParams({ e: String(expiresAt) });
  if (filename) qs.set("n", filename);
  qs.set("s", toBase64Url(sig));
  return `${baseUrl.replace(/\/+$/, "")}${FILE_LINK_PATH}${path}?${qs}`;
}

export type VerifyResult =
  | { ok: true; key: string; filename: string | null; expiresAt: number }
  | { ok: false; status: 403 | 404 | 410; reason: string };

/**
 * Check a request URL. Never throws: every failure is a status the Worker
 * returns as is. 410 = expired (a real link, ask for a new one), 403 = bad or
 * missing signature, 404 = not a file-link path or not a servable key.
 */
export async function verifyFileLink(
  url: URL,
  secret: string,
  nowSeconds: number
): Promise<VerifyResult> {
  // Trimmed on both sides: a secret stored with a trailing newline by one
  // CLI must not turn every download into a 403.
  secret = secret.trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    return { ok: false, status: 403, reason: "signing secret not configured" };
  }
  if (!url.pathname.startsWith(FILE_LINK_PATH)) {
    return { ok: false, status: 404, reason: "not a file link" };
  }
  let key: string;
  try {
    key = url.pathname
      .slice(FILE_LINK_PATH.length)
      .split("/")
      .map(decodeURIComponent)
      .join("/");
  } catch {
    return { ok: false, status: 404, reason: "malformed path" };
  }
  if (!isServableKey(key)) {
    return { ok: false, status: 404, reason: "key not servable" };
  }

  const e = url.searchParams.get("e") ?? "";
  const s = url.searchParams.get("s") ?? "";
  const filename = url.searchParams.get("n") ?? "";
  if (!/^\d{1,12}$/.test(e)) {
    return { ok: false, status: 403, reason: "missing or bad expiry" };
  }
  const sig = fromBase64Url(s);
  if (!sig) return { ok: false, status: 403, reason: "missing or bad signature" };

  const expiresAt = Number(e);
  // Signature first, expiry second: an attacker learns nothing about expiry
  // from a forged link, and a genuine expired link gets the helpful 410.
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    sig as BufferSource,
    message(key, expiresAt, filename) as BufferSource
  );
  if (!valid) return { ok: false, status: 403, reason: "signature mismatch" };
  if (expiresAt <= nowSeconds) {
    return { ok: false, status: 410, reason: "link expired" };
  }
  return { ok: true, key, filename: filename || null, expiresAt };
}

/**
 * RFC 6266 attachment header that survives ASCII and Unicode names. Same
 * shape the presigned path signs (client.ts attachmentDisposition).
 */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(
    filename
  )}`;
}
