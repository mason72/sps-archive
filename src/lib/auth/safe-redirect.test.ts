import { describe, expect, it } from "vitest";
import { safeRedirectPath } from "./safe-redirect";

describe("safeRedirectPath", () => {
  it("keeps a same-origin path, query and hash included", () => {
    expect(safeRedirectPath("/events/abc?tab=share#top")).toBe("/events/abc?tab=share#top");
    expect(safeRedirectPath("/ops")).toBe("/ops");
    expect(safeRedirectPath("/")).toBe("/");
  });

  it.each([
    ["protocol-relative", "//evil.com"],
    ["absolute URL", "https://evil.com"],
    ["backslash, which browsers read as a slash", "/\\evil.com"],
    ["backslash after the slash pair", "/\\/evil.com"],
    ["javascript: URL", "javascript:alert(1)"],
    ["tab that the URL parser drops", "/\t/evil.com"],
    ["newline that the URL parser drops", "/\n/evil.com"],
    ["leading space", " /events"],
    ["bare host", "evil.com"],
    ["dot segments that resolve to //", "/..//evil.com"],
    ["encoded dot segments that resolve to //", "/%2e%2e//evil.com"],
  ])("refuses %s", (_label, attack) => {
    expect(safeRedirectPath(attack)).toBe("/");
  });

  it("an encoded backslash stays a path on this site", () => {
    expect(safeRedirectPath("/%5Cevil.com")).toBe("/%5Cevil.com");
  });

  it("falls back when there is no value", () => {
    expect(safeRedirectPath(null)).toBe("/");
    expect(safeRedirectPath("")).toBe("/");
    expect(safeRedirectPath(undefined, "/events")).toBe("/events");
  });
});
