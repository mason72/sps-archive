/**
 * The request handler behind files.pixeltrunk.com (workers/files/index.ts is
 * a two-line wrapper around it). Lives in src/ so vitest can drive it with a
 * fake bucket and the root type check covers it.
 *
 * It serves exactly one thing: the R2 object a valid signed link names
 * (file-link.ts). Range requests are honored, so a big ZIP download can
 * resume and a download manager can split it. Nothing is cached at the edge:
 * these are private files behind short-lived links.
 */
import { attachmentDisposition, verifyFileLink } from "./file-link";

// The slice of the Workers R2 binding this handler uses. Declared here so the
// file type-checks under the Next tsconfig without @cloudflare/workers-types.
export interface R2RangeOut {
  offset?: number;
  length?: number;
  suffix?: number;
}
export interface R2ObjectLike {
  size: number;
  httpEtag: string;
  uploaded: Date;
  range?: R2RangeOut;
  writeHttpMetadata(headers: Headers): void;
}
export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream;
}
export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(
    key: string,
    options?: { range?: Headers; onlyIf?: Headers }
  ): Promise<R2ObjectBodyLike | R2ObjectLike | null>;
}

export interface FileServerEnv {
  BUCKET: R2BucketLike;
  FILES_SIGNING_SECRET: string;
}

const TEXT = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };

const MESSAGES: Record<number, string> = {
  403: "This download link is not valid.",
  404: "Not found.",
  410: "This download link has expired. Go back to the gallery and click Download again for a fresh one.",
};

function textResponse(status: number, method: string): Response {
  return new Response(method === "HEAD" ? null : MESSAGES[status] ?? "Error", {
    status,
    headers: TEXT,
  });
}

function hasBody(o: R2ObjectLike | R2ObjectBodyLike): o is R2ObjectBodyLike {
  return "body" in o && o.body != null;
}

export async function handleFileRequest(
  request: Request,
  env: FileServerEnv,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<Response> {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { ...TEXT, allow: "GET, HEAD" },
    });
  }

  const url = new URL(request.url);
  if (url.pathname === "/" || url.pathname === "/healthz") {
    return new Response(method === "HEAD" ? null : "ok", { status: 200, headers: TEXT });
  }

  const link = await verifyFileLink(url, env.FILES_SIGNING_SECRET ?? "", nowSeconds);
  if (!link.ok) return textResponse(link.status, method);

  const headers = new Headers();
  const fillHeaders = (object: R2ObjectLike) => {
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("last-modified", object.uploaded.toUTCString());
    headers.set("accept-ranges", "bytes");
    // Private file behind a short-lived link: never cache at the edge or in a
    // shared proxy, and never let a browser keep it past the link's life.
    headers.set("cache-control", "private, no-store");
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    // Always a download, never rendered: this domain is same-site with the
    // app, so an inline SVG or HTML object here would be a script-injection
    // hole. The sandbox policy is the second lock on the same door.
    headers.set("content-security-policy", "default-src 'none'; sandbox");
    headers.set(
      "content-disposition",
      attachmentDisposition(link.filename ?? link.key.split("/").pop() ?? "download")
    );
  };

  if (method === "HEAD") {
    const object = await env.BUCKET.head(link.key);
    if (!object) return textResponse(404, method);
    fillHeaders(object);
    headers.set("content-length", String(object.size));
    return new Response(null, { status: 200, headers });
  }

  // Only a single, well-formed byte range goes to R2. Anything else
  // (multi-range, reversed, malformed) is ignored and the whole file sent,
  // as RFC 9110 14.2 allows, rather than risking an R2 error turning a
  // valid request into a 502.
  const rangeHeader = request.headers.get("range");
  const useRange = rangeHeader !== null && isSingleByteRange(rangeHeader);
  const rangeHeaders = new Headers();
  if (useRange) rangeHeaders.set("range", rangeHeader!.trim());

  const read = async (headers: Headers) => {
    try {
      return { object: await env.BUCKET.get(link.key, { range: headers, onlyIf: request.headers }) };
    } catch (err) {
      return { err };
    }
  };

  let got = await read(rangeHeaders);
  // If-Range: resume only if the file is still the one the client has, else
  // send it whole (RFC 9110 13.1.5), judged against the object we actually
  // read, so a file replaced between two calls cannot be spliced.
  const ifRange = request.headers.get("if-range");
  if (useRange && ifRange && got.object) {
    const o = got.object;
    const isEtag = ifRange.startsWith('"') || ifRange.startsWith("W/");
    const same = isEtag ? ifRange === o.httpEtag : ifRange === o.uploaded.toUTCString();
    if (!same) {
      if (hasBody(o)) await o.body.cancel();
      got = await read(new Headers());
    }
  }

  if ("err" in got) {
    // R2 throws on a Range past the end of the file. Only that is a 416 (with
    // the size, so the client can recover); anything else is our failure,
    // and a 416 there would tell a download manager the file is complete.
    if (useRange) {
      const current = await env.BUCKET.head(link.key).catch(() => null);
      if (current && rangeUnsatisfiable(rangeHeader!, current.size)) {
        return new Response(null, {
          status: 416,
          headers: { ...TEXT, "content-range": `bytes */${current.size}` },
        });
      }
    }
    console.error("files: R2 get failed", (got.err as Error)?.message);
    return new Response("Download temporarily unavailable. Please try again.", {
      status: 502,
      headers: TEXT,
    });
  }
  const object = got.object ?? null;
  if (!object) return textResponse(404, method);
  fillHeaders(object);

  // get() with onlyIf returns metadata without a body when a precondition
  // fails. Decide which one (RFC 9110 13.2.2): a failed If-Match, or a failed
  // If-Unmodified-Since when there is no If-Match, is 412; otherwise it was a
  // cache check (If-None-Match / If-Modified-Since) and the answer is 304.
  if (!hasBody(object)) {
    return new Response(null, {
      status: preconditionFailed(request.headers, object) ? 412 : 304,
      headers,
    });
  }

  const r = object.range;
  if (useRange && r) {
    // Clamp to the object: never trust a reported length past the end, or
    // Content-Length promises bytes the body will not deliver.
    let start: number;
    let length: number;
    if (r.suffix !== undefined) {
      length = Math.min(r.suffix, object.size);
      start = object.size - length;
    } else {
      start = r.offset ?? 0;
      length = Math.min(r.length ?? object.size - start, object.size - start);
    }
    if (length <= 0 || start >= object.size) {
      await object.body.cancel();
      return new Response(null, {
        status: 416,
        headers: { ...TEXT, "content-range": `bytes */${object.size}` },
      });
    }
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("content-length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}

/** True when a single-range header cannot overlap an object of this size. */
function rangeUnsatisfiable(range: string, size: number): boolean {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m) return false;
  if (m[1] === "") return m[2] === "0" || size === 0; // suffix of 0 bytes
  return Number(m[1]) >= size;
}

/** One `bytes=a-b`, `bytes=a-` or `bytes=-n` range, start <= end. */
function isSingleByteRange(range: string): boolean {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (m[1] === "" && m[2] === "")) return false;
  if (m[1] !== "" && m[2] !== "") return Number(m[1]) <= Number(m[2]);
  return true;
}

function etagList(header: string): string[] {
  return header.split(",").map((t) => t.trim()).filter(Boolean);
}

/** True when a strict precondition (If-Match / If-Unmodified-Since) failed. */
function preconditionFailed(h: Headers, object: R2ObjectLike): boolean {
  const ifMatch = h.get("if-match");
  if (ifMatch !== null) {
    const tags = etagList(ifMatch);
    return !(tags.includes("*") || tags.includes(object.httpEtag));
  }
  const ius = h.get("if-unmodified-since");
  if (ius !== null) {
    const t = Date.parse(ius);
    // Second precision, as HTTP dates are.
    return !Number.isNaN(t) && Math.floor(object.uploaded.getTime() / 1000) > Math.floor(t / 1000);
  }
  return false;
}
