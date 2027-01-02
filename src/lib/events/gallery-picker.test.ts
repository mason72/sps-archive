import { describe, expect, it } from "vitest";
import {
  galleryPickerUrl,
  pickerMoreNote,
  pickerNote,
  pickerSearchTerm,
  toGalleryOptions,
  type PickerEventRow,
} from "./gallery-picker";

const row = (id: string, name: string, extra: Partial<PickerEventRow> = {}): PickerEventRow => ({
  id,
  name,
  ...extra,
});

describe("pickerSearchTerm", () => {
  it("searches from two characters; shorter shows the newest galleries", () => {
    expect(pickerSearchTerm("")).toBe("");
    expect(pickerSearchTerm(" a ")).toBe("");
    expect(pickerSearchTerm(" ap ")).toBe("ap");
  });

  it("a query of only the characters the server strips is not a search", () => {
    expect(pickerSearchTerm("((")).toBe("");
    expect(pickerSearchTerm("%%,")).toBe("");
    expect(pickerSearchTerm("(a)")).toBe("");
    expect(pickerSearchTerm("Smith (2024)")).toBe("Smith  2024");
  });
});

describe("pickerNote", () => {
  it("one typed character is not a search yet, and the list says so", () => {
    expect(pickerNote("z", "", "First 50 shown. Type a name to search all 1,472.")).toBe(
      "Type one more character to search every gallery."
    );
    expect(pickerNote("((", "", null)).toBe("Type one more character to search every gallery.");
  });

  it("otherwise it is the more-note, or nothing", () => {
    expect(pickerNote("", "", null)).toBeNull();
    expect(pickerNote("", "", "First 50 shown.")).toBe("First 50 shown.");
    expect(pickerNote("ap", "ap", "3 more match.")).toBe("3 more match.");
  });
});

describe("galleryPickerUrl", () => {
  it("asks the server to search, so a gallery past the first page can be found", () => {
    expect(galleryPickerUrl("")).toBe("/api/events?limit=50");
    expect(galleryPickerUrl("AP Conference")).toBe("/api/events?limit=50&q=AP+Conference");
  });

  it("encodes what was typed", () => {
    expect(galleryPickerUrl("Q&A // 2024")).toBe("/api/events?limit=50&q=Q%26A+%2F%2F+2024");
  });
});

describe("toGalleryOptions", () => {
  const data = {
    events: [
      row("open", "The gallery that is open"),
      row("a", "Autodesk University", { images: [{ count: 812 }], coverThumbnailUrl: "https://x/t.jpg" }),
      row("site", "TDP Website", { settings: { website: true } }),
      row("work", "TDP Work", { settings: { work: true } }),
      row("n", "Count unavailable", { images: null }),
    ],
  };

  it("never offers the gallery that is open", () => {
    expect(toGalleryOptions(data, "open", "copy").map((g) => g.id)).toEqual(["a", "site", "work", "n"]);
  });

  it("offers website and Work galleries for a copy, not for a move", () => {
    expect(toGalleryOptions(data, "open", "move").map((g) => g.id)).toEqual(["a", "n"]);
  });

  it("keeps an unavailable count as null, never 0", () => {
    const [a, , , n] = toGalleryOptions(data, "open", "copy");
    expect(a).toEqual({
      id: "a",
      name: "Autodesk University",
      imageCount: 812,
      coverThumbnailUrl: "https://x/t.jpg",
      isWebsite: false,
    });
    expect(n.imageCount).toBeNull();
  });

  it("an answer with no events is an empty list", () => {
    expect(toGalleryOptions({}, "open", "copy")).toEqual([]);
  });
});

describe("pickerMoreNote", () => {
  const events = Array.from({ length: 50 }, (_, i) => row(String(i), `G${i}`));

  it("says nothing when the server sent everything", () => {
    expect(pickerMoreNote({ events: events.slice(0, 12), total: 12 }, "")).toBeNull();
    expect(pickerMoreNote({ events: events.slice(0, 3), total: 3 }, "ap")).toBeNull();
    expect(pickerMoreNote({ events: [] }, "ap")).toBeNull();
  });

  it("with no search, says the list is the newest part of the whole archive", () => {
    expect(pickerMoreNote({ events, total: 1472 }, "")).toBe(
      "First 50 shown. Type a name to search all 1,472."
    );
  });

  it("with a search, says how many more match", () => {
    expect(pickerMoreNote({ events, total: 163 }, "headshots")).toBe(
      "113 more match. Keep typing to narrow it down."
    );
  });
});
