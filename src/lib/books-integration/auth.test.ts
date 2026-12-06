import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Wrap the real constant-time compare in a spy, so the test can prove the key
// check goes THROUGH it (a plain === would pass every other assertion here).
vi.mock("@/lib/shares/hash", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/shares/hash")>();
  return { ...real, timingSafeEqualStr: vi.fn(real.timingSafeEqualStr) };
});

import { timingSafeEqualStr } from "@/lib/shares/hash";
import { checkBooksKey, requireBooksKey } from "./auth";

const KEY = "s3cret-books-key-0123456789";
const req = (key?: string) =>
  new Request("https://app.pixeltrunk.com/api/integrations/books/guest-share", {
    method: "POST",
    headers: key === undefined ? {} : { "X-Books-Key": key },
  });

describe("checkBooksKey", () => {
  beforeEach(() => {
    vi.mocked(timingSafeEqualStr).mockClear();
  });

  it("is 503 when the server has no key, whatever is presented (never open)", () => {
    for (const configured of [undefined, null, ""]) {
      const v = checkBooksKey(KEY, configured);
      expect(v).toMatchObject({ ok: false, status: 503 });
      expect(!v.ok && v.error).toMatch(/BOOKS_INTEGRATION_KEY/);
    }
    expect(checkBooksKey(undefined, undefined)).toMatchObject({ ok: false, status: 503 });
  });

  it("is 401 for a missing or wrong key", () => {
    expect(checkBooksKey(null, KEY)).toMatchObject({ ok: false, status: 401 });
    expect(checkBooksKey("", KEY)).toMatchObject({ ok: false, status: 401 });
    expect(checkBooksKey(KEY + "x", KEY)).toMatchObject({ ok: false, status: 401 });
    expect(checkBooksKey(KEY.slice(0, -1) + "Z", KEY)).toMatchObject({ ok: false, status: 401 });
    expect(checkBooksKey(KEY.toUpperCase(), KEY)).toMatchObject({ ok: false, status: 401 });
  });

  it("accepts the exact key, compared in constant time", () => {
    expect(checkBooksKey(KEY, KEY)).toEqual({ ok: true });
    expect(timingSafeEqualStr).toHaveBeenCalledWith(KEY, KEY);
    vi.mocked(timingSafeEqualStr).mockClear();
    checkBooksKey("wrong-but-same-length-key!!", KEY);
    expect(timingSafeEqualStr).toHaveBeenCalledTimes(1);
  });
});

describe("requireBooksKey (reads the header and the env)", () => {
  const saved = process.env.BOOKS_INTEGRATION_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.BOOKS_INTEGRATION_KEY;
    else process.env.BOOKS_INTEGRATION_KEY = saved;
  });

  it("answers 503 with a clear message when the env var is missing", async () => {
    delete process.env.BOOKS_INTEGRATION_KEY;
    const res = requireBooksKey(req(KEY));
    expect(res?.status).toBe(503);
    expect((await res!.json()).error).toMatch(/BOOKS_INTEGRATION_KEY/);
    expect(res!.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("answers 401 without the header or with the wrong key, and null with the right one", () => {
    process.env.BOOKS_INTEGRATION_KEY = KEY;
    expect(requireBooksKey(req())?.status).toBe(401);
    expect(requireBooksKey(req("nope"))?.status).toBe(401);
    expect(requireBooksKey(req(KEY))).toBeNull();
  });

  it("does not accept the Scout header in its place", () => {
    process.env.BOOKS_INTEGRATION_KEY = KEY;
    const other = new Request("https://app.pixeltrunk.com/x", { headers: { "X-Scout-Key": KEY } });
    expect(requireBooksKey(other)?.status).toBe(401);
  });
});
