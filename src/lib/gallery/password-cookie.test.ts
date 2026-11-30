import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  GALLERY_AUTH_MAX_AGE,
  galleryAuthCookieName,
  isGalleryUnlocked,
  mintGalleryAuthToken,
} from "./password-cookie";

/**
 * The gallery password cookie used to be the share id itself. These tests are
 * the reasons it is not any more: a password change must lock out an earlier
 * guest, a share id must not be a credential, and a cookie must not outlive
 * its week server-side.
 */

const share = { id: "share-1", password_hash: "pbkdf2$310000$salt-a$hash-a" };
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

describe("gallery password cookie", () => {
  beforeEach(() => vi.stubEnv("GALLERY_SESSION_SECRET", "test-secret-one"));
  afterEach(() => vi.unstubAllEnvs());

  it("opens the share it was minted for", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    expect(token).toMatch(/^v1\.[0-9a-z]+\.[0-9a-f]{64}$/);
    expect(isGalleryUnlocked(token, share, NOW + 1000)).toBe(true);
  });

  it("never names the share id (it cannot be written from one)", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    expect(token).not.toContain(share.id);
  });

  it("refuses the old cookie shape: the bare share id", () => {
    // This is exactly what /verify used to set, and every reader accepted.
    expect(isGalleryUnlocked(share.id, share, NOW)).toBe(false);
  });

  it("locks out every earlier guest when the password changes", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    const changed = { ...share, password_hash: "pbkdf2$310000$salt-b$hash-b" };
    expect(isGalleryUnlocked(token, changed, NOW + 1000)).toBe(false);
  });

  it("does not open a different share", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    expect(isGalleryUnlocked(token, { ...share, id: "share-2" }, NOW)).toBe(false);
  });

  it("expires server-side after its lifetime, whatever the browser keeps", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    const justInside = NOW + (GALLERY_AUTH_MAX_AGE - 60) * 1000;
    const justOutside = NOW + (GALLERY_AUTH_MAX_AGE + 60) * 1000;
    expect(isGalleryUnlocked(token, share, justInside)).toBe(true);
    expect(isGalleryUnlocked(token, share, justOutside)).toBe(false);
  });

  it("refuses a token issued in the future, a tampered one, and junk", () => {
    const future = mintGalleryAuthToken(share, NOW + 10 * 60_000)!;
    expect(isGalleryUnlocked(future, share, NOW)).toBe(false);
    const token = mintGalleryAuthToken(share, NOW)!;
    const flipped = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
    expect(isGalleryUnlocked(flipped, share, NOW)).toBe(false);
    // Re-dating a real signature must not work either.
    const [, , mac] = token.split(".");
    expect(isGalleryUnlocked(`v1.${(NOW / 1000 + 5).toString(36)}.${mac}`, share, NOW + 6000)).toBe(false);
    for (const junk of ["", "v1", "v1..", "v2.abc.def", "a.b.c.d", null, undefined]) {
      expect(isGalleryUnlocked(junk, share, NOW)).toBe(false);
    }
  });

  it("refuses a token signed with another secret", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    vi.stubEnv("GALLERY_SESSION_SECRET", "a-different-secret");
    expect(isGalleryUnlocked(token, share, NOW)).toBe(false);
  });

  it("fails closed with no secret: nothing minted, nothing opens", () => {
    const token = mintGalleryAuthToken(share, NOW)!;
    vi.stubEnv("GALLERY_SESSION_SECRET", "");
    expect(mintGalleryAuthToken(share, NOW)).toBeNull();
    expect(isGalleryUnlocked(token, share, NOW)).toBe(false);
  });

  it("an unprotected share needs no cookie, and gets none minted", () => {
    const open = { id: "share-3", password_hash: null };
    expect(isGalleryUnlocked(undefined, open)).toBe(true);
    expect(mintGalleryAuthToken(open)).toBeNull();
  });

  it("names the cookie per slug", () => {
    expect(galleryAuthCookieName("abc123")).toBe("gallery_auth_abc123");
  });
});

describe("gallery cookie vs the act-as cookie (they share GALLERY_SESSION_SECRET)", () => {
  beforeEach(() => vi.stubEnv("GALLERY_SESSION_SECRET", "shared-secret"));
  afterEach(() => vi.unstubAllEnvs());

  it("a gallery token's payload and signature never verify as an act-as cookie", async () => {
    const { decodeActAs } = await import("@/lib/auth/impersonation");
    const token = mintGalleryAuthToken(share, NOW)!;
    const [, issuedAt, mac] = token.split(".");
    const payload = `gallery-auth:v1:${share.id}:${share.password_hash}:${issuedAt}`;
    expect(decodeActAs(`${Buffer.from(payload).toString("base64url")}.${mac}`)).toBeNull();
  });
});
