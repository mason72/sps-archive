// Server only (node:crypto). Never import this from a client component:
// deliveries.ts is the browser-safe half (2026-12-11, a client import of the
// combined file broke the bundle).
import { createHmac, timingSafeEqual } from "node:crypto";

/** How long a signed webhook stays acceptable, either side of now (replay guard). */
const SIGNATURE_TOLERANCE_S = 5 * 60;

/**
 * Verify a Resend webhook. Resend signs with Svix: HMAC-SHA256 over
 * `${svix-id}.${svix-timestamp}.${raw body}`, keyed with the base64 part of
 * the `whsec_` secret; the header lists one or more `v1,<base64>` signatures
 * separated by spaces (several during a secret rotation). Hand-written rather
 * than a dependency: it is twenty lines, and the tests below pin it against a
 * signature computed independently.
 */
export function verifyResendSignature(input: {
  secret: string;
  id: string | null;
  timestamp: string | null;
  signature: string | null;
  body: string;
  nowMs?: number;
}): boolean {
  const { secret, id, timestamp, signature, body } = input;
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) return false;
  const now = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(now - ts) > SIGNATURE_TOLERANCE_S) return false;

  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();

  for (const part of signature.split(" ")) {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) continue;
    const given = Buffer.from(sig, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return true;
  }
  return false;
}
