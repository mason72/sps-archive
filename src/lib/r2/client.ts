import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  CopyObjectCommand,
  type _Object,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Upload } from "@aws-sdk/lib-storage";
import { PassThrough } from "node:stream";
import { createR2GetPresigner } from "./presign";
import { attachmentDisposition, signFileLink } from "./file-link";

/**
 * TIMEOUTS for every R2 client in the app, because a socket that dies
 * mid-request otherwise waits forever.
 *
 * 2026-09-09: one R2 PUT hung for two hours with 0% CPU and a single
 * ESTABLISHED socket, and since the Pixieset ingest awaits its workers with
 * one Promise.all, that one call froze the whole collection at 2,792 of 2,834
 * photos — silently, because the loop only prints a run's output when it
 * exits. The intent is an IDLE limit: a large transfer that is still moving
 * must never trip it; a transfer that has stopped moving for two minutes is
 * dead. A timeout is a retryable error to the SDK, so a flaky connection costs
 * a retry, not a stall.
 *
 * ⚠️ That limit is `socketTimeout`, NOT `requestTimeout` (2026-10-20). On
 * @smithy/node-http-handler 4.9.x `requestTimeout` is a TOTAL-time timer that
 * only logs a WARN unless `throwOnRequestTimeout` is set, so the original
 * `requestTimeout: 120_000` had silently stopped protecting anything after an
 * SDK upgrade. Proof against a local server that accepts and never answers:
 * scripts/triage/r2-timeout-mode-probe.ts (requestTimeout hangs past its
 * deadline; socketTimeout aborts on time).
 *
 * What it covers, precisely: smithy arms the idle timer ~3 s into a request
 * and clears it when response HEADERS arrive. So it catches a request that
 * goes silent before answering (the 2026-09-09 PUT hang, a hung copy), but NOT
 * a download whose body stalls after quick headers. Calls that must never hang
 * pass their own `abortSignal: AbortSignal.timeout(...)` (getObjectSize,
 * listObjectsPage, copyToInfrequentAccess). getObjectBuffer and the thumbnail
 * generator's GET still rely on the platform's function limit for that case.
 */
export const R2_REQUEST_HANDLER = { connectionTimeout: 10_000, socketTimeout: 120_000 };

/**
 * The app's S3 client settings, in one place. presign.test.ts builds its SDK
 * oracle from this same function, so a setting that changes what getSignedUrl
 * emits (responseChecksumValidation, forcePathStyle, …) changes the oracle
 * too, and the byte-identity test goes red instead of comparing against a
 * stale copy.
 */
export function r2ClientConfig(env: {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
}) {
  return {
    region: "auto",
    endpoint: `https://${env.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.accessKeyId,
      secretAccessKey: env.secretAccessKey,
    },
    requestHandler: R2_REQUEST_HANDLER,
  };
}

const R2 = new S3Client(
  r2ClientConfig({
    accountId: process.env.R2_ACCOUNT_ID!,
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  })
);

const BUCKET = process.env.R2_BUCKET_NAME!;

/** Upload a file buffer to R2 */
export async function uploadToR2(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string
): Promise<{ key: string; url: string }> {
  await R2.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );

  return {
    key,
    url: `${process.env.R2_PUBLIC_URL}/${key}`,
  };
}

/** Upload with custom object metadata (x-amz-meta-*) — e.g. raster input hashes. */
export async function uploadToR2WithMetadata(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
  metadata: Record<string, string>
): Promise<{ key: string }> {
  await R2.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
      Metadata: metadata,
    })
  );
  return { key };
}

/** Download an object into memory. Server-side composition only — keep it small. */
export async function getObjectBuffer(key: string, maxBytes?: number): Promise<Buffer> {
  if (maxBytes !== undefined) {
    // The presigned-PUT path can't enforce size; refuse to buffer oversized
    // objects instead of eating the compose job's memory.
    const head = await R2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    if ((head.ContentLength ?? 0) > maxBytes) {
      throw new Error(`${key} exceeds ${maxBytes} bytes (${head.ContentLength})`);
    }
  }
  const response = await R2.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  if (!response.Body) throw new Error(`Failed to download ${key} from R2`);
  return Buffer.from(await response.Body.transformToByteArray());
}

/** Object metadata (x-amz-meta-*), or null when the object doesn't exist. */
export async function getObjectMetadata(
  key: string
): Promise<Record<string, string> | null> {
  try {
    const head = await R2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return head.Metadata ?? {};
  } catch {
    return null;
  }
}

/** Generate a presigned upload URL for direct client-side uploads */
export async function getPresignedUploadUrl(
  key: string,
  contentType: string,
  expiresIn = 3600
): Promise<string> {
  return getSignedUrl(
    R2,
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ContentType: contentType,
    }),
    { expiresIn }
  );
}

/**
 * Generate a presigned download URL.
 *
 * Pass `filename` for the SAVE path: it signs `ResponseContentDisposition:
 * attachment`, so the browser downloads the file (to Downloads) on a plain
 * navigation. Without it, the `download` attribute on an <a> is the only
 * hint — and browsers IGNORE that for cross-origin URLs (R2 is a different
 * origin), so the link just opens the image in a tab instead. Omit `filename`
 * for display/lightbox URLs, which must render inline.
 */
export async function getPresignedDownloadUrl(
  key: string,
  expiresIn = 3600,
  filename?: string
): Promise<string> {
  return getSignedUrl(
    R2,
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ...(filename
        ? { ResponseContentDisposition: attachmentDisposition(filename) }
        : {}),
    }),
    { expiresIn }
  );
}

/**
 * A link for the guest to SAVE a file (ZIPs, single-photo downloads).
 *
 * When FILES_BASE_URL and FILES_SIGNING_SECRET are set, the link points at
 * our own domain (files.pixeltrunk.com, the Worker in workers/files/), because
 * corporate filters block `*.r2.cloudflarestorage.com` as "FileHost" and a
 * guest on a work network could never fetch a presigned R2 link (2026-11-30,
 * see file-link.ts). When they are unset (local dev, previews), it falls back
 * to the presigned R2 link, which is what every download used before.
 *
 * Display URLs (thumbnails, lightbox) still use presigned R2 links; moving
 * them is a separate decision because every tile would become a Worker
 * request.
 */
export async function getDownloadLink(
  key: string,
  expiresIn: number,
  filename: string
): Promise<string> {
  const baseUrl = process.env.FILES_BASE_URL?.trim();
  const secret = process.env.FILES_SIGNING_SECRET?.trim();
  if (baseUrl && secret) {
    try {
      return await signFileLink({
        baseUrl,
        secret,
        key,
        expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
        filename,
      });
    } catch (err) {
      // A bad secret or a key outside zips/ and events/ must cost the guest
      // the corporate-filter fix, never the download itself.
      reportDownloadLinkFallback(`signing failed: ${(err as Error).message}`);
    }
  } else if (baseUrl || secret) {
    // Half-configured: downloads still work (presigned), but the corporate
    // filter problem is back.
    reportDownloadLinkFallback("FILES_BASE_URL and FILES_SIGNING_SECRET must both be set");
  } else if (process.env.VERCEL_ENV === "production") {
    reportDownloadLinkFallback("FILES_BASE_URL and FILES_SIGNING_SECRET are unset in production");
  }
  return getPresignedDownloadUrl(key, expiresIn, filename);
}

/**
 * A fallback still delivers the file, so nothing visibly breaks, which is
 * exactly why it must not stay in the logs: in production it means guests
 * behind corporate filters are blocked again. Reported to system_errors
 * (the ops alert path) once per process, logged every time.
 */
let downloadLinkFallbackReported = false;
function reportDownloadLinkFallback(reason: string): void {
  console.error(`getDownloadLink: using presigned R2 (${reason})`);
  if (process.env.VERCEL_ENV !== "production" || downloadLinkFallbackReported) return;
  downloadLinkFallbackReported = true;
  void import("@/lib/monitoring/report")
    .then(({ reportSystemError }) =>
      reportSystemError("r2.download-link-fallback", reason)
    )
    .catch(() => {});
}

/**
 * DETERMINISTIC presigned URLs for GRID THUMBNAILS.
 *
 * Presigning embeds a timestamp+signature, so naively re-signing on every
 * event fetch hands the browser a brand-new URL for an unchanged file — the
 * cache misses and the whole grid re-downloads. During an upload session
 * (live refresh every ~1.5s) that meant constantly re-fetching hundreds of
 * progressive JPEGs over a saturated connection: tiles sat on their blurry
 * first scan.
 *
 * SigV4 is fully deterministic given the same signing inputs, so quantizing
 * the signing time to a half-expiry window makes every server — across
 * serverless instances AND cold starts — produce the byte-identical URL (a
 * per-instance memo alone proved useless on Vercel: consecutive requests hit
 * different lambdas). URLs rotate once per window with at least half their
 * validity remaining, and the browser cache holds within a session.
 *
 * Use for immutable grid assets only; downloads should stay freshly signed.
 *
 * Signed by presign.ts (the bare SigV4 signer, byte-identical to getSignedUrl
 * and ~8x faster), because a gallery payload signs thousands of these per
 * load (lesson 198).
 */
const presignGet = createR2GetPresigner({
  accountId: process.env.R2_ACCOUNT_ID!,
  bucket: BUCKET,
  accessKeyId: process.env.R2_ACCESS_KEY_ID!,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
});

/**
 * Per-instance memo of signed URLs, oldest out first. It used to CLEAR itself
 * past 20,000 entries, and one guest load of Webex One signs ~33,000, so the
 * biggest galleries emptied it during every request and never hit it at all.
 * 60,000 entries is roughly 45 MB of strings at ~700 bytes each; past that the
 * first-inserted tenth goes. That is mostly entries from older signing
 * windows, but on a busy instance it can be current ones, which only costs a
 * re-sign.
 */
const SIGNED_URL_MEMO_MAX = 60_000;
const signedUrlMemo = new Map<string, string>();

function rememberSignedUrl(memoKey: string, url: string): void {
  if (signedUrlMemo.size >= SIGNED_URL_MEMO_MAX) {
    let drop = SIGNED_URL_MEMO_MAX / 10;
    for (const k of signedUrlMemo.keys()) {
      signedUrlMemo.delete(k);
      if (--drop <= 0) break;
    }
  }
  signedUrlMemo.set(memoKey, url);
}

export async function getCachedThumbnailUrl(
  key: string,
  expiresIn = 14400
): Promise<string> {
  const windowMs = (expiresIn * 1000) / 2;
  const signingDate = new Date(Math.floor(Date.now() / windowMs) * windowMs);
  // expiresIn is part of the URL, so it is part of the key; the "t:" and
  // "d:" prefixes keep the two shapes of key from ever colliding.
  const memoKey = `t:${signingDate.getTime()}:${expiresIn}:${key}`;

  const memoized = signedUrlMemo.get(memoKey);
  if (memoized) return memoized;

  const url = await presignGet(key, { expiresIn, signingDate });
  rememberSignedUrl(memoKey, url);
  return url;
}

/**
 * Deterministic presigned URL for any immutable object (same quantized-
 * window scheme as getCachedThumbnailUrl, shared memo). Used by the gallery
 * payload's originalUrl/downloadUrl: 2 x N fresh signs per request was pure
 * CPU waste, and rotating URLs defeated the browser's cache of full-res
 * originals between lightbox visits (audit #11). Quantization guarantees at
 * least half of expiresIn remains on any URL handed out.
 */
export async function getCachedDownloadUrl(
  key: string,
  expiresIn = 3600,
  filename?: string
): Promise<string> {
  const windowMs = (expiresIn * 1000) / 2;
  const signingDate = new Date(Math.floor(Date.now() / windowMs) * windowMs);
  // JSON, because a filename may itself contain ":".
  const memoKey = `d:${signingDate.getTime()}:${expiresIn}:${JSON.stringify([filename ?? null, key])}`;

  const memoized = signedUrlMemo.get(memoKey);
  if (memoized) return memoized;

  const url = await presignGet(key, {
    expiresIn,
    signingDate,
    ...(filename ? { contentDisposition: attachmentDisposition(filename) } : {}),
  });
  rememberSignedUrl(memoKey, url);
  return url;
}

/**
 * Stream an arbitrary-size body into R2 via multipart upload. Unlike
 * PutObject-with-a-Buffer, this consumes the stream with real backpressure
 * (parts are read on demand), so a multi-GB ZIP build holds ~queueSize x
 * partSize in memory, never the whole archive.
 */
export async function uploadStreamToR2(
  key: string,
  body: NodeJS.ReadableStream,
  contentType: string
): Promise<void> {
  // lib-storage instanceof-checks against node:stream's Readable, which
  // userland streams (archiver extends readable-stream) fail — pipe through
  // a genuine PassThrough. Backpressure is preserved: pipe() pauses the
  // source when the PassThrough (and thus the multipart reader) is busy.
  const bridge = new PassThrough();
  body.pipe(bridge);
  const upload = new Upload({
    // The dep tree resolves lib-storage and client-s3 to different @smithy
    // type versions; the wire protocol is identical — cast at the boundary.
    client: R2 as unknown as ConstructorParameters<typeof Upload>[0]["client"],
    params: { Bucket: BUCKET, Key: key, Body: bridge, ContentType: contentType },
    partSize: 16 * 1024 * 1024,
    queueSize: 3,
    leavePartsOnError: false,
  });
  await upload.done();
}

/**
 * Does an object exist in R2? (HEAD — no body transfer.)
 * Used by the upload reconciler to tell a slow upload from a ghost row.
 */
export async function objectExistsInR2(key: string): Promise<boolean> {
  try {
    await R2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/** Did R2 answer "no such object" (as opposed to failing to answer)? */
export function isR2NotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

/**
 * Byte length of an object: a number when it exists, null when R2 says it does
 * not. Any other failure THROWS, so a caller deciding whether to delete
 * something can never mistake "R2 did not answer" for "the bytes are gone"
 * (objectExistsInR2 folds both into false, which is fine for a nudge and wrong
 * for a delete).
 */
export async function getObjectSize(key: string, timeoutMs = 15_000): Promise<number | null> {
  try {
    const head = await R2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }), {
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    return head.ContentLength ?? 0;
  } catch (err) {
    if (isR2NotFound(err)) return null;
    throw err;
  }
}

/**
 * One page (≤1,000 keys, lexical order) of the bucket under `prefix`, resuming
 * after `startAfter`. Hard 60 s limit (a page takes ~1.3 s): the idle timeout
 * cannot catch a body that stalls after quick headers.
 */
export async function listObjectsPage(
  prefix: string,
  startAfter?: string
): Promise<{ objects: _Object[]; truncated: boolean }> {
  const res = await R2.send(
    new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, StartAfter: startAfter, MaxKeys: 1000 }),
    { abortSignal: AbortSignal.timeout(60_000) }
  );
  return { objects: res.Contents ?? [], truncated: !!res.IsTruncated };
}

/**
 * Re-store an object in R2's Infrequent Access class by copying it onto
 * itself. Server-side and atomic: the key either still holds the old object or
 * holds the identical bytes at the cheaper class (proved by sha256 round-trip,
 * scripts/triage/r2-ia-probe.ts, 2026-10-20). `etag` is the one the caller
 * listed, so an object overwritten since then is refused (412), not re-filed.
 * Hard 150 s limit across the SDK's retries (a copy takes ~2.8 s), so one hung
 * copy cannot hold a walk past its step's time limit.
 */
export async function copyToInfrequentAccess(key: string, etag: string): Promise<void> {
  await R2.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      Key: key,
      CopySource: encodeURI(`${BUCKET}/${key}`),
      CopySourceIfMatch: etag,
      MetadataDirective: "COPY",
      StorageClass: "STANDARD_IA",
    }),
    { abortSignal: AbortSignal.timeout(150_000) }
  );
}

/**
 * Server-side copy of one object to another key in the same bucket (no bytes
 * through the app). Bounded by `timeoutMs` across the SDK's retries, so a hung
 * copy cannot outlive the request that asked for it.
 */
export async function copyWithinR2(
  sourceKey: string,
  destKey: string,
  contentType: string,
  timeoutMs = 60_000,
  { ifMatch }: { ifMatch?: string } = {}
): Promise<void> {
  await R2.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      Key: destKey,
      CopySource: encodeURI(`${BUCKET}/${sourceKey}`),
      MetadataDirective: "REPLACE",
      ContentType: contentType,
      // Copy only the exact object version the caller checked; R2 answers 412
      // when the source has changed since.
      ...(ifMatch ? { CopySourceIfMatch: ifMatch } : {}),
    }),
    { abortSignal: AbortSignal.timeout(timeoutMs) }
  );
}

/** ETag (quotes stripped) and size of an object, bounded by `timeoutMs`. */
export async function headR2Object(
  key: string,
  timeoutMs = 15_000
): Promise<{ etag: string; size: number }> {
  const head = await R2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }), {
    abortSignal: AbortSignal.timeout(timeoutMs),
  });
  return { etag: normalizeEtag(head.ETag), size: Number(head.ContentLength ?? -1) };
}

/** An ETag without its surrounding quotes (headers and SDKs disagree on them). */
export function normalizeEtag(etag: string | null | undefined): string {
  return String(etag ?? "").replace(/^W\//, "").replace(/^"+|"+$/g, "");
}

/** Delete a file from R2 */
export async function deleteFromR2(key: string): Promise<void> {
  await R2.send(
    new DeleteObjectCommand({
      Bucket: BUCKET,
      Key: key,
    })
  );
}

/**
 * Delete every object under `prefix`, 1,000 per request. Returns the keys
 * that failed. Only for folders ONE owner provably owns (an event's
 * branding/covers/attachments): never for `events/<id>/` as a whole, because
 * a merge leaves live rows' files under a deleted event's folder (lesson 164).
 */
export async function deleteR2Prefix(prefix: string): Promise<{ deleted: number; failedKeys: string[] }> {
  if (!/^events\/[^/]+\/[^/]+\/$/.test(prefix)) throw new Error(`refusing to delete prefix ${prefix}`);
  let deleted = 0;
  const failedKeys: string[] = [];
  let token: string | undefined;
  do {
    const page = await R2.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
    const keys = (page.Contents ?? []).map((o) => o.Key!).filter(Boolean);
    if (keys.length > 0) {
      const res = await R2.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      const errs = (res.Errors ?? []).map((e) => e.Key ?? "?");
      failedKeys.push(...errs);
      deleted += keys.length - errs.length;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return { deleted, failedKeys };
}

/**
 * Delete exactly these keys, 1,000 per request. Returns the keys that failed.
 * The caller decides the list (the overlay cleanup builds it from the rows);
 * this never widens it to a prefix.
 */
export async function deleteR2Keys(keys: string[]): Promise<{ deleted: number; failedKeys: string[] }> {
  let deleted = 0;
  const failedKeys: string[] = [];
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    const res = await R2.send(
      new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true } }),
      { abortSignal: AbortSignal.timeout(60_000) }
    );
    const errs = (res.Errors ?? []).map((e) => e.Key ?? "?");
    failedKeys.push(...errs);
    deleted += chunk.length - errs.length;
  }
  return { deleted, failedKeys };
}

/**
 * Delete an image's ENTIRE R2 footprint: the original, all three thumbnail
 * variants, and (for video) the remuxed mp4 rendition. Best-effort per key so
 * one miss doesn't strand the rest.
 *
 * Deleting only the original was a storage leak — the 3 derivatives lived on
 * forever (deleted events/images left ~18GB of orphans). Callers on the delete
 * path use this instead of a bare deleteFromR2(original).
 *
 * Returns the keys that FAILED (empty on success). It never rejects, so a
 * caller counting `Promise.allSettled` rejections always reads zero; read the
 * returned list instead when the failure count matters.
 */
export async function deleteImageAssets(
  r2Key: string,
  mediaType?: string | null
): Promise<string[]> {
  const keys = [
    r2Key,
    getThumbnailKey(r2Key, "thumb-sm"),
    getThumbnailKey(r2Key, "thumb-md"),
    getThumbnailKey(r2Key, "thumb-lg"),
  ];
  if (mediaType === "video") {
    const displayKey = getVideoDisplayKey(r2Key);
    if (displayKey !== r2Key) keys.push(displayKey);
  }
  const failed: string[] = [];
  await Promise.all(
    keys.map((k) =>
      deleteFromR2(k).catch((err) => {
        failed.push(k);
        console.error("R2 delete failed for", k, err);
      })
    )
  );
  return failed;
}

/** Build the R2 key path for an image */
export function buildImageKey(
  eventId: string,
  filename: string,
  variant?: "thumb-sm" | "thumb-md" | "thumb-lg"
): string {
  const base = `events/${eventId}`;
  if (variant) {
    return `${base}/thumbnails/${variant}/${filename}`;
  }
  return `${base}/originals/${filename}`;
}

/** Get the public CDN URL for an image */
export function getPublicUrl(key: string): string {
  return `${process.env.R2_PUBLIC_URL}/${key}`;
}

/**
 * Derive a thumbnail key from an original r2_key.
 *
 * Original:  events/{eventId}/originals/{filename}
 * Thumbnail: events/{eventId}/thumbnails/{variant}/{filename}.jpg
 */
export function getThumbnailKey(
  r2Key: string,
  variant: "thumb-sm" | "thumb-md" | "thumb-lg" = "thumb-md"
): string {
  // Parse original key: events/{eventId}/originals/{filename}
  const parts = r2Key.split("/");
  // parts = ["events", eventId, "originals", filename]
  if (parts.length < 4 || parts[2] !== "originals") return r2Key;

  const eventId = parts[1];
  const filename = parts.slice(3).join("/");
  const thumbFilename = filename.replace(/\.[^.]+$/, ".jpg");
  return `events/${eventId}/thumbnails/${variant}/${thumbFilename}`;
}

/** Image formats a browser can render directly in an <img> tag. */
const WEB_VIEWABLE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif", "avif"]);

/** Video containers the upload pipeline accepts. */
const VIDEO_EXTS = new Set(["mp4", "mov"]);

/** Is this original directly renderable in the browser? (TIFF/etc. are not.) */
export function isWebViewable(key: string): boolean {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return WEB_VIEWABLE_EXTS.has(ext);
}

/** Is this original a video, by container extension? */
export function isVideoKey(key: string): boolean {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EXTS.has(ext);
}

/**
 * The key of a video's web-playable rendition.
 *
 * MP4 originals play everywhere, so they pass through 1:1. QuickTime (.mov)
 * containers don't play in Firefox, so the video pipeline remuxes them
 * losslessly (-c copy) to events/{eventId}/video/{filename}.mp4 and that
 * rendition is what display/publish use. The raw original stays untouched
 * for download fidelity.
 */
export function getVideoDisplayKey(r2Key: string): string {
  if (r2Key.toLowerCase().endsWith(".mp4")) return r2Key;
  const parts = r2Key.split("/");
  // parts = ["events", eventId, "originals", filename]
  if (parts.length < 4 || parts[2] !== "originals") return r2Key;
  const eventId = parts[1];
  const filename = parts.slice(3).join("/");
  return `events/${eventId}/video/${filename.replace(/\.[^.]+$/, ".mp4")}`;
}

/**
 * The key to use for *displaying* an asset (lightbox / full view / site).
 *
 * Browsers can't render TIFF (and other non-web formats) in an <img>, so for
 * those we fall back to the largest JPEG thumbnail (thumb-lg, 800px). The raw
 * original is still served separately for download. Web-viewable originals
 * (JPEG/PNG/WebP/…) display at full resolution as before. Video originals
 * resolve to their web-playable mp4 rendition (for a <video> tag — posters
 * for <img> contexts come from the thumbnail variants instead).
 */
export function getDisplayKey(r2Key: string): string {
  if (isVideoKey(r2Key)) return getVideoDisplayKey(r2Key);
  return isWebViewable(r2Key) ? r2Key : getThumbnailKey(r2Key, "thumb-lg");
}

/**
 * The key to display an asset to a viewer who may NOT have the original —
 * a guest whose share gates downloads behind a per-image PIN.
 *
 * `getDisplayKey` cannot be reused here: for a web-viewable original it
 * returns the ORIGINAL key, so a "display only" URL built from it hands over
 * the exact bytes the gate exists to withhold. Stills therefore drop to the
 * 800px rendition.
 *
 * Returns **null for video**, which has no withheld-safe rendition at all:
 * an `.mp4` original passes through `getVideoDisplayKey` untouched, and a
 * `.mov`'s rendition is a lossless `-c copy` remux — bit-identical essence in
 * a different container. The caller must omit the asset rather than leak it.
 */
export function getWithheldDisplayKey(r2Key: string): string | null {
  if (isVideoKey(r2Key)) return null;
  return getThumbnailKey(r2Key, "thumb-lg");
}
