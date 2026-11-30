import { describe, expect, it } from "vitest";
import { signFileLink } from "./file-link";
import { handleFileRequest, type R2BucketLike, type R2ObjectBodyLike } from "./file-server";

const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
const BASE = "https://files.example.test";
const NOW = 1_800_000_000;
const BYTES = new TextEncoder().encode("0123456789");

interface FakeOpts {
  /** Throw this from get() regardless of range (a transient R2 failure). */
  failGet?: boolean;
}

function fakeBucket(opts: FakeOpts = {}): R2BucketLike & { calls: string[] } {
  const calls: string[] = [];
  const meta = (range?: R2ObjectBodyLike["range"]) => ({
    size: BYTES.length,
    httpEtag: '"etag1"',
    uploaded: new Date("2026-11-30T00:00:00Z"),
    range,
    writeHttpMetadata(h: Headers) {
      h.set("content-type", "application/zip");
    },
  });
  return {
    calls,
    async head(key) {
      calls.push(`head:${key}`);
      return key === "zips/a/b.zip" ? meta() : null;
    },
    async get(key, o) {
      calls.push(`get:${key}`);
      if (opts.failGet) throw new Error("R2 hiccup");
      if (key !== "zips/a/b.zip") return null;
      const inm = o?.onlyIf?.get("if-none-match");
      const im = o?.onlyIf?.get("if-match");
      if ((inm && inm === '"etag1"') || (im && im !== '"etag1"')) return meta();
      const rh = o?.range?.get("range");
      if (!rh) return { ...meta(), body: new Blob([BYTES]).stream() };
      const m = /^bytes=(\d*)-(\d*)$/.exec(rh)!;
      if (m[1] === "") {
        const suffix = Number(m[2]);
        return { ...meta({ suffix }), body: new Blob([BYTES.slice(-suffix)]).stream() };
      }
      const offset = Number(m[1]);
      if (offset >= BYTES.length) throw new Error("range not satisfiable");
      const end = m[2] === "" ? BYTES.length - 1 : Number(m[2]);
      // Deliberately UNCLAMPED, the pessimistic reading of R2: the reported
      // length is what was asked for, the body is what exists.
      return {
        ...meta({ offset, length: end - offset + 1 }),
        body: new Blob([BYTES.slice(offset, end + 1)]).stream(),
      };
    },
  };
}

async function link(key = "zips/a/b.zip", expiresAt = NOW + 60) {
  return signFileLink({ baseUrl: BASE, secret: SECRET, key, expiresAt, filename: "Kym Gallery.zip" });
}

function req(url: string, init?: RequestInit) {
  return new Request(url, init);
}

describe("files Worker handler", () => {
  it("serves the object as an attachment with no caching", async () => {
    const res = await handleFileRequest(req(await link()), { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET }, NOW);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("0123456789");
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-length")).toBe("10");
    expect(res.headers.get("content-disposition")).toContain('filename="Kym Gallery.zip"');
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
  });

  it("answers ranges with 206 and a correct Content-Range", async () => {
    const env = { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET };
    const mid = await handleFileRequest(req(await link(), { headers: { range: "bytes=2-5" } }), env, NOW);
    expect(mid.status).toBe(206);
    expect(mid.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await mid.text()).toBe("2345");
    const open = await handleFileRequest(req(await link(), { headers: { range: "bytes=7-" } }), env, NOW);
    expect(open.headers.get("content-range")).toBe("bytes 7-9/10");
    const suffix = await handleFileRequest(req(await link(), { headers: { range: "bytes=-3" } }), env, NOW);
    expect(suffix.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await suffix.text()).toBe("789");
    const past = await handleFileRequest(req(await link(), { headers: { range: "bytes=50-" } }), env, NOW);
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */10");
    const overlong = await handleFileRequest(req(await link(), { headers: { range: "bytes=4-500" } }), env, NOW);
    expect(overlong.status).toBe(206);
    expect(overlong.headers.get("content-range")).toBe("bytes 4-9/10");
    expect(overlong.headers.get("content-length")).toBe("6");
    expect(await overlong.text()).toBe("456789");
  });

  it("a failure that is not a bad range is 502, never 416", async () => {
    const env = { BUCKET: fakeBucket({ failGet: true }), FILES_SIGNING_SECRET: SECRET };
    const ranged = await handleFileRequest(req(await link(), { headers: { range: "bytes=2-5" } }), env, NOW);
    expect(ranged.status).toBe(502);
    const whole = await handleFileRequest(req(await link()), env, NOW);
    expect(whole.status).toBe(502);
  });

  it("If-Range resumes only the same file", async () => {
    const env = { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET };
    const same = await handleFileRequest(req(await link(), { headers: { range: "bytes=2-5", "if-range": '"etag1"' } }), env, NOW);
    expect(same.status).toBe(206);
    const changed = await handleFileRequest(req(await link(), { headers: { range: "bytes=2-5", "if-range": '"old"' } }), env, NOW);
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe("0123456789");
  });

  it("conditional requests: matched cache check is 304, failed If-Match is 412", async () => {
    const env = { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET };
    const cached = await handleFileRequest(req(await link(), { headers: { "if-none-match": '"etag1"' } }), env, NOW);
    expect(cached.status).toBe(304);
    const stale = await handleFileRequest(req(await link(), { headers: { "if-match": '"other"' } }), env, NOW);
    expect(stale.status).toBe(412);
    // If-Match passes, If-None-Match matches: the failed check is the cache one.
    const both = await handleFileRequest(req(await link(), { headers: { "if-match": '"etag1"', "if-none-match": '"etag1"' } }), env, NOW);
    expect(both.status).toBe(304);
  });

  it("a range R2 should not see is ignored and the whole file sent", async () => {
    const bucket = fakeBucket();
    const env = { BUCKET: bucket, FILES_SIGNING_SECRET: SECRET };
    for (const range of ["bytes=0-1,5-6", "bytes=5-2", "items=0-3", "bytes=-"]) {
      const res = await handleFileRequest(req(await link(), { headers: { range } }), env, NOW);
      expect(res.status, range).toBe(200);
      expect(await res.text()).toBe("0123456789");
    }
  });

  it("If-Range is judged on the object read, with no extra lookup when it matches", async () => {
    const bucket = fakeBucket();
    const env = { BUCKET: bucket, FILES_SIGNING_SECRET: SECRET };
    await handleFileRequest(req(await link(), { headers: { range: "bytes=2-5", "if-range": '"etag1"' } }), env, NOW);
    expect(bucket.calls).toEqual(["get:zips/a/b.zip"]);
  });

  it("a link with no filename is still a download, never rendered", async () => {
    const plain = await signFileLink({ baseUrl: BASE, secret: SECRET, key: "zips/a/b.zip", expiresAt: NOW + 60 });
    const res = await handleFileRequest(req(plain), { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET }, NOW);
    expect(res.headers.get("content-disposition")).toContain('attachment; filename="b.zip"');
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  it("a Worker secret with a trailing newline still verifies", async () => {
    const res = await handleFileRequest(req(await link()), { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET + "\n" }, NOW);
    expect(res.status).toBe(200);
  });

  it("HEAD of a missing object is 404", async () => {
    const res = await handleFileRequest(req(await link("zips/a/gone.zip"), { method: "HEAD" }), { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET }, NOW);
    expect(res.status).toBe(404);
  });

  it("HEAD returns headers and size with no body", async () => {
    const res = await handleFileRequest(req(await link(), { method: "HEAD" }), { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET }, NOW);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("10");
    expect(await res.text()).toBe("");
  });

  it("never touches the bucket for a bad, expired or unsigned link", async () => {
    const bucket = fakeBucket();
    const env = { BUCKET: bucket, FILES_SIGNING_SECRET: SECRET };
    const good = new URL(await link());
    const tampered = new URL(good);
    tampered.searchParams.set("n", "other.zip");
    expect((await handleFileRequest(req(tampered.href), env, NOW)).status).toBe(403);
    expect((await handleFileRequest(req(await link("zips/a/b.zip", NOW)), env, NOW)).status).toBe(410);
    expect((await handleFileRequest(req(`${BASE}/f/zips/a/b.zip`), env, NOW)).status).toBe(403);
    expect((await handleFileRequest(req(`${BASE}/zips/a/b.zip`), env, NOW)).status).toBe(404);
    expect(bucket.calls).toEqual([]);
  });

  it("a Worker missing its secret refuses everything", async () => {
    const bucket = fakeBucket();
    const res = await handleFileRequest(req(await link()), { BUCKET: bucket, FILES_SIGNING_SECRET: "" }, NOW);
    expect(res.status).toBe(403);
    expect(bucket.calls).toEqual([]);
  });

  it("404s a signed link whose object is gone, and 405s writes", async () => {
    const env = { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET };
    expect((await handleFileRequest(req(await link("zips/a/gone.zip")), env, NOW)).status).toBe(404);
    expect((await handleFileRequest(req(await link(), { method: "PUT", body: "x" }), env, NOW)).status).toBe(405);
  });

  it("answers the health check", async () => {
    const res = await handleFileRequest(req(`${BASE}/healthz`), { BUCKET: fakeBucket(), FILES_SIGNING_SECRET: SECRET }, NOW);
    expect(res.status).toBe(200);
  });
});
