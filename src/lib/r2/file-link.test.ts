import { describe, expect, it } from "vitest";
import { isServableKey, signFileLink, verifyFileLink } from "./file-link";

const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
const BASE = "https://files.example.test";
const NOW = 1_800_000_000;

async function sign(key: string, filename?: string, expiresAt = NOW + 3600) {
  return new URL(await signFileLink({ baseUrl: BASE, secret: SECRET, key, expiresAt, filename }));
}

describe("file links", () => {
  it("round-trips a zip link with its filename", async () => {
    const url = await sign("zips/abc/def.zip", "Kym's Gallery.zip");
    expect(url.origin).toBe(BASE);
    const r = await verifyFileLink(url, SECRET, NOW);
    expect(r).toEqual({ ok: true, key: "zips/abc/def.zip", filename: "Kym's Gallery.zip", expiresAt: NOW + 3600 });
  });

  it("round-trips keys and names with spaces, unicode and reserved characters", async () => {
    const key = "events/e1/originals/José Núñez #2 & co?.jpg";
    const url = await sign(key, "José Núñez #2.jpg");
    const r = await verifyFileLink(url, SECRET, NOW);
    expect(r.ok && r.key).toBe(key);
    expect(r.ok && r.filename).toBe("José Núñez #2.jpg");
  });

  it("a link with no filename verifies with filename null", async () => {
    const r = await verifyFileLink(await sign("zips/a/b.zip"), SECRET, NOW);
    expect(r.ok && r.filename).toBeNull();
  });

  it("rejects a tampered key, expiry or filename (403)", async () => {
    const url = await sign("zips/a/b.zip", "x.zip");
    const otherKey = new URL(url);
    otherKey.pathname = "/f/zips/a/c.zip";
    const laterExp = new URL(url);
    laterExp.searchParams.set("e", String(NOW + 999_999));
    const otherName = new URL(url);
    otherName.searchParams.set("n", "evil.html");
    const dropName = new URL(url);
    dropName.searchParams.delete("n");
    for (const u of [otherKey, laterExp, otherName, dropName]) {
      expect(await verifyFileLink(u, SECRET, NOW)).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("rejects the right link under the wrong secret (403)", async () => {
    const url = await sign("zips/a/b.zip");
    expect(await verifyFileLink(url, SECRET + "x", NOW)).toMatchObject({ ok: false, status: 403 });
  });

  it("expired links answer 410, and only once the signature is genuine", async () => {
    const url = await sign("zips/a/b.zip", undefined, NOW);
    expect(await verifyFileLink(url, SECRET, NOW)).toMatchObject({ ok: false, status: 410 });
    expect(await verifyFileLink(url, SECRET, NOW - 1)).toMatchObject({ ok: true });
    const forged = new URL(url);
    forged.searchParams.set("s", "AAAA");
    expect(await verifyFileLink(forged, SECRET, NOW)).toMatchObject({ ok: false, status: 403 });
  });

  it("missing or malformed signature and expiry are 403", async () => {
    const url = await sign("zips/a/b.zip");
    const noSig = new URL(url);
    noSig.searchParams.delete("s");
    const badSig = new URL(url);
    badSig.searchParams.set("s", "not base64!");
    const badExp = new URL(url);
    badExp.searchParams.set("e", "12.5");
    for (const u of [noSig, badSig, badExp]) {
      expect(await verifyFileLink(u, SECRET, NOW)).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("refuses to sign or serve keys outside zips/ and events/", async () => {
    for (const key of ["secrets/x", "../zips/a", "zips/../secrets/x", "zips//a", "zips/a\nb", "zipsx/a"]) {
      expect(isServableKey(key)).toBe(false);
      await expect(signFileLink({ baseUrl: BASE, secret: SECRET, key, expiresAt: NOW })).rejects.toThrow();
    }
    const u = new URL(`${BASE}/f/secrets/x?e=${NOW + 10}&s=AAAA`);
    expect(await verifyFileLink(u, SECRET, NOW)).toMatchObject({ ok: false, status: 404 });
    const encodedTraversal = new URL(`${BASE}/f/zips/%2E%2E/secrets/x?e=${NOW + 10}&s=AAAA`);
    expect(await verifyFileLink(encodedTraversal, SECRET, NOW)).toMatchObject({ ok: false, status: 404 });
  });

  it("will not sign or verify with a short secret", async () => {
    await expect(signFileLink({ baseUrl: BASE, secret: "short", key: "zips/a", expiresAt: NOW })).rejects.toThrow();
    const url = await sign("zips/a/b.zip");
    expect(await verifyFileLink(url, "", NOW)).toMatchObject({ ok: false, status: 403 });
  });
});
