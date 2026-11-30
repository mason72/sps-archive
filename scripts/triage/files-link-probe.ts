/**
 * Live check of files.pixeltrunk.com (workers/files/README.md). Read-only.
 *
 *   npx tsx scripts/triage/files-link-probe.ts <secret-file> [--base <url>]
 *
 * The secret comes from a FILE (mode 600), never argv. Picks the newest ready
 * ZIP that still exists in R2 (falls back to a thumbnail), then checks:
 *  - /healthz answers 200
 *  - a Range read returns 206 with the SAME bytes R2 holds (read via the SDK)
 *  - a full GET answers 200 with the object's size and an attachment name
 *    (the body is cancelled after the first chunk; nothing big is downloaded)
 *  - a range running past the end is clamped, one starting past it is 416
 *    with the size, and HEAD reports the size
 *  - a tampered link is 403, an expired one 410, a key outside zips/ and
 *    events/ 404, and a link signed with the WRONG secret 403 (the control
 *    that proves the Worker checks the signature at all)
 * Exits 1 on any failure.
 */
import fs from "node:fs";
for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

async function main() {
  const secretFile = process.argv[2];
  if (!secretFile || secretFile.startsWith("--")) {
    throw new Error("usage: files-link-probe.ts <secret-file> [--base <url>]");
  }
  const bi = process.argv.indexOf("--base");
  const base = bi > 0 ? process.argv[bi + 1] : "https://files.pixeltrunk.com";
  const secret = fs.readFileSync(secretFile, "utf8").trim();

  const { createClient } = await import("@supabase/supabase-js");
  const { signFileLink } = await import("../../src/lib/r2/file-link");
  const { getObjectSize, getThumbnailKey } = await import("../../src/lib/r2/client");
  const { S3Client, GetObjectCommand } = await import("@aws-sdk/client-s3");
  const s = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

  // Pick a real object: newest ready ZIP still in R2, else a thumbnail.
  let key: string | null = null;
  const { data: jobs, error: jobsErr } = await s
    .from("zip_jobs")
    .select("r2_key")
    .eq("status", "ready")
    .not("r2_key", "is", null)
    .order("ready_at", { ascending: false })
    .limit(10);
  if (jobsErr) throw jobsErr;
  for (const j of jobs ?? []) {
    if (j.r2_key && (await getObjectSize(j.r2_key)) !== null) {
      key = j.r2_key;
      break;
    }
  }
  if (!key) {
    const { data: img, error } = await s.from("images").select("r2_key").eq("processing_status", "complete").order("created_at", { ascending: false }).limit(1).single();
    if (error) throw error;
    key = getThumbnailKey(img.r2_key);
  }
  const size = await getObjectSize(key);
  if (size === null) throw new Error(`picked key has no object: ${key}`);
  console.log(`object: ${key.startsWith("zips/") ? "zip" : "thumbnail"}, ${size} bytes`);

  let failed = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
    if (!ok) failed++;
  };
  const now = Math.floor(Date.now() / 1000);
  const sign = (k: string, exp: number, sec = secret) =>
    signFileLink({ baseUrl: base, secret: sec, key: k, expiresAt: exp, filename: "Probe Download.zip" });

  const h = await fetch(`${base}/healthz`);
  check("healthz", h.status === 200, String(h.status));

  // Range read compared byte-for-byte against R2 itself.
  const n = Math.min(4096, size);
  const good = await sign(key, now + 300);
  const r = await fetch(good, { headers: { range: `bytes=0-${n - 1}` } });
  const got = Buffer.from(await r.arrayBuffer());
  const r2 = new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY! },
  });
  const direct = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key, Range: `bytes=0-${n - 1}` }));
  const want = Buffer.from(await direct.Body!.transformToByteArray());
  check("range 206", r.status === 206, `${r.status} ${r.headers.get("content-range")}`);
  check("range bytes match R2", got.length === n && got.equals(want), `${got.length} bytes`);

  const full = await fetch(good);
  check("full GET 200", full.status === 200, String(full.status));
  check("content-length = object size", full.headers.get("content-length") === String(size), full.headers.get("content-length") ?? "none");
  check("attachment name", (full.headers.get("content-disposition") ?? "").includes('filename="Probe Download.zip"'));
  check("not cacheable", full.headers.get("cache-control") === "private, no-store");
  await full.body?.cancel();

  const tail = await fetch(good, { headers: { range: `bytes=${size - 10}-${size + 5000}` } });
  check("over-long range clamps to the end", tail.status === 206 && tail.headers.get("content-range") === `bytes ${size - 10}-${size - 1}/${size}` && (await tail.arrayBuffer()).byteLength === 10, tail.headers.get("content-range") ?? String(tail.status));
  const past = await fetch(good, { headers: { range: `bytes=${size}-` } });
  check("range past the end -> 416 with size", past.status === 416 && past.headers.get("content-range") === `bytes */${size}`, `${past.status} ${past.headers.get("content-range")}`);
  const multi = await fetch(good, { headers: { range: "bytes=0-1,5-6" } });
  check("multi-range ignored -> 200 whole file", multi.status === 200, `${multi.status} ${multi.headers.get("content-range")} len ${multi.headers.get("content-length")} type ${multi.headers.get("content-type")}`);
  await multi.body?.cancel();
  const bigSuffix = await fetch(good, { headers: { range: `bytes=-${size + 1000}` } });
  check("suffix longer than file -> whole file", (bigSuffix.status === 206 && bigSuffix.headers.get("content-range") === `bytes 0-${size - 1}/${size}`) || bigSuffix.status === 200, `${bigSuffix.status} ${bigSuffix.headers.get("content-range")}`);
  await bigSuffix.body?.cancel();
  const headRes = await fetch(good, { method: "HEAD" });
  check("HEAD 200 with size", headRes.status === 200 && headRes.headers.get("content-length") === String(size));
  check("sandboxed, never rendered", (full.headers.get("content-security-policy") ?? "").includes("sandbox"));

  const tampered = new URL(good);
  tampered.searchParams.set("n", "Other.zip");
  check("tampered -> 403", (await fetch(tampered)).status === 403);
  const expired = await fetch(await sign(key, now - 5));
  check("expired -> 410", expired.status === 410, String(expired.status));
  const wrongSecret = await fetch(await sign(key, now + 300, secret + "-wrong-secret-control"));
  check("wrong secret -> 403 (control)", wrongSecret.status === 403, String(wrongSecret.status));
  const outside = await fetch(`${base}/f/secrets/x?e=${now + 300}&s=AAAA`);
  check("outside prefix -> 404", outside.status === 404, String(outside.status));

  console.log(failed ? `${failed} FAILED` : "all passed");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
