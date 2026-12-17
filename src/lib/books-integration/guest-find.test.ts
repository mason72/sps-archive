import { describe, it, expect } from "vitest";
import {
  anywherePattern,
  filenameMatchesName,
  filenameNamePart,
  firstWordPattern,
  guestNameWords,
  parseGuestFindBody,
} from "./guest-find";

const GUEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const SPS_EVT = "11111111-1111-4111-8111-111111111111";

/** Does the database's narrowing let this filename through? (JS RegExp stands in for Postgres `~`.) */
const narrows = (name: string, filename: string) =>
  new RegExp(firstWordPattern(guestNameWords(name)[0]), "u").test(filename);

describe("guestNameWords", () => {
  it("folds accents, case and in-word punctuation, and cuts on spaces and hyphens", () => {
    expect(guestNameWords("Mandi Goyn")).toEqual(["mandi", "goyn"]);
    expect(guestNameWords("  José   Núñez ")).toEqual(["jose", "nunez"]);
    expect(guestNameWords("jose nunez")).toEqual(["jose", "nunez"]);
    expect(guestNameWords("José Núñez")).toEqual(["jose", "nunez"]); // a Mac export's decomposed form
    expect(guestNameWords("Mary-Kate O’Neill")).toEqual(["mary", "kate", "oneill"]);
    expect(guestNameWords("Søren Straße")).toEqual(["soren", "strasse"]);
    expect(guestNameWords("Ｍａｎｄｉ")).toEqual(["mandi"]); // full-width, NFKD
    expect(guestNameWords("Mandi Goyn")).toEqual(["mandi", "goyn"]); // no-break space
    expect(guestNameWords("- ' .")).toEqual([]);
  });
});

describe("filenameMatchesName", () => {
  const f = "Mandi Goyn_26-08-05_Appfolio_322.jpg";
  it("takes the text before the first underscore as the name", () => {
    expect(filenameNamePart(f)).toBe("Mandi Goyn");
    expect(filenameNamePart("no-underscore.jpg")).toBe("no-underscore.jpg");
  });

  it("matches the exact words only: never a prefix, a longer name, or another order", () => {
    expect(filenameMatchesName(f, guestNameWords("Mandi Goyn"))).toBe(true);
    expect(filenameMatchesName(f, guestNameWords("mandi goyn"))).toBe(true);
    expect(filenameMatchesName(f, guestNameWords("Mandi"))).toBe(false);
    expect(filenameMatchesName(f, guestNameWords("Goyn"))).toBe(false);
    expect(filenameMatchesName(f, guestNameWords("Goyn Mandi"))).toBe(false);
    expect(filenameMatchesName(f, guestNameWords("Mandi Goyn Smith"))).toBe(false);
    expect(filenameMatchesName("Mandi Goynes_26-08-05_Appfolio_1.jpg", guestNameWords("Mandi Goyn"))).toBe(false);
    expect(filenameMatchesName("Mandi_26-08-05_Appfolio_1.jpg", guestNameWords("Mandi Goyn"))).toBe(false);
    expect(filenameMatchesName("Mandi Goyn_26-08-05_Appfolio_1.jpg", guestNameWords("Mandi Goynes"))).toBe(false);
    expect(filenameMatchesName(null, guestNameWords("Mandi Goyn"))).toBe(false);
    expect(filenameMatchesName(f, [])).toBe(false);
  });

  it("folds accents and case on both sides", () => {
    for (const file of [
      "José Núñez_26-08-05_Acme_001.jpg",
      "José Núñez_26-08-05_Acme_002.jpg",
      "JOSE NUNEZ_26-08-05_Acme_003.jpg",
    ]) {
      expect(filenameMatchesName(file, guestNameWords("jose nunez")), file).toBe(true);
      expect(filenameMatchesName(file, guestNameWords("José Núñez")), file).toBe(true);
    }
  });
});

describe("firstWordPattern: the database narrowing", () => {
  it("is built from fixed classes only, whatever the name holds", () => {
    expect(firstWordPattern("ab")).toBe(
      "^[^A-Za-z0-9_]*(?:[aA]|[^ -~]|(?<=[^ -~]))[^A-Za-z0-9_]*(?:[bB]|[^ -~]|(?<=[^ -~]))"
    );
    // Regex syntax in the request never reaches the pattern: it is not a letter or digit.
    const words = guestNameWords("M.*a(n)d|i\\ Goyn");
    expect(words[0]).toBe("mandi");
    expect(firstWordPattern(words[0])).not.toMatch(/\.\*|\(n\)|\|i/);
  });

  it("lets through every filename the exact rule would match, in every encoding", () => {
    const cases: [string, string][] = [
      ["Mandi Goyn", "Mandi Goyn_26-08-05_Appfolio_322.jpg"],
      ["mandi goyn", "MANDI GOYN_26-08-05_Appfolio_322.jpg"],
      ["jose nunez", "José Núñez_26-08-05_Acme_001.jpg"],
      ["jose nunez", "José Núñez_26-08-05_Acme_001.jpg"],
      ["José Núñez", "Jose Nunez_26-08-05_Acme_001.jpg"],
      ["José Núñez", "José Núñez_26-08-05_Acme_001.jpg"],
      ["Emile Zola", "Émile Zola_26-08-05_Acme_1.jpg"],
      ["Lukasz Nowak", "Łukasz Nowak_26-08-05_Acme_1.jpg"],
      ["Soren Kierk", "Søren Kierk_26-08-05_Acme_1.jpg"],
      ["Strasse Anna", "Straße Anna_26-08-05_Acme_1.jpg"],
      ["Aesa Lind", "Æsa Lind_26-08-05_Acme_1.jpg"],
      ["Thora Ek", "Þora Ek_26-08-05_Acme_1.jpg"],
      ["Oneill Pat", "O'Neill Pat_26-08-05_Acme_1.jpg"],
      ["Oneill Pat", "O’Neill Pat_26-08-05_Acme_1.jpg"],
      ["Mary Kate", "Mary-Kate_26-08-05_Acme_1.jpg"],
      ["Mandi Goyn", "Mandi Goyn_26-08-05_Acme_1.jpg"],
      ["Mandi Goyn", " Mandi Goyn_26-08-05_Acme_1.jpg"],
      ["Mandi Goyn", "- Mandi Goyn_26-08-05_Acme_1.jpg"],
      ["Mandi", "Mandi_26-08-05_Acme_1.jpg"],
      ["Agent 47", "Agent 47_26-08-05_Acme_1.jpg"],
      ["47 Agent", "47 Agent_26-08-05_Acme_1.jpg"],
      ["Алёна Smith", "Алёна Smith_26-08-05_Acme_1.jpg"],
      // One character the fold turns into several letters (found in review).
      ["김민수", "김민수_26-08-05_Samsung_001.jpg"],
      ["Sofia Lee", "Soﬁa Lee_26-08-05_Acme_1.jpg"],
      ["Ijsbrand Vos", "Ĳsbrand Vos_26-08-05_Acme_1.jpg"],
      ["Dzenan Ko", "ǅenan Ko_26-08-05_Acme_1.jpg"],
      ["Grosse Ana", "Groẞe Ana_26-08-05_Acme_1.jpg"],
      ["Caesar Ek", "Cæsar Ek_26-08-05_Acme_1.jpg"],
      ["Oeuvre Lu", "Œuvre Lu_26-08-05_Acme_1.jpg"],
      ["Strasse Anna", "Straße Anna_26-08-05_Acme_1.jpg"],
    ];
    for (const [name, file] of cases) {
      expect(filenameMatchesName(file, guestNameWords(name)), `${name} | ${file} (exact)`).toBe(true);
      expect(narrows(name, file), `${name} | ${file} (narrowing)`).toBe(true);
    }
  });

  it("is a superset over every encoding of a corpus of real-world spellings", () => {
    const names = [
      "José Núñez", "Søren Kierkegaard", "Łukasz Żółć", "Straße Groß", "Ærø Œuvre", "Þóra Ðað",
      "Nguyễn Thị Minh Khai", "Đỗ Ái", "Lê Hà", "Mary-Kate O’Neill", "D'Angelo Smith",
      "김민수", "山田 太郎", "Алёна Петрова", "Ĳsbrand ǅenan", "Soﬁa Fl", "Ｍａｎｄｉ Goyn", "İlker Çelik",
    ];
    const encodings = (n: string) => [
      n, n.normalize("NFC"), n.normalize("NFD"), n.normalize("NFKC"), n.normalize("NFKD"),
      n.toUpperCase(), n.toLowerCase(), guestNameWords(n).join(" "),
    ];
    let checked = 0;
    for (const n of names) {
      for (const fileSpelling of encodings(n)) {
        const file = `${fileSpelling}_26-08-05_Acme_1.jpg`;
        for (const reqSpelling of encodings(n)) {
          if (!filenameMatchesName(file, guestNameWords(reqSpelling))) continue;
          checked++;
          expect(narrows(reqSpelling, file), `${reqSpelling} | ${file}`).toBe(true);
        }
      }
    }
    expect(checked).toBeGreaterThan(500); // the exact rule really did accept these
  });

  it("keeps most other guests out of the read", () => {
    for (const file of [
      "Amanda Smith_26-08-05_Appfolio_1.jpg",
      "Sandi Goyn_26-08-05_Appfolio_1.jpg",
      "Mandy Goyn_26-08-05_Appfolio_1.jpg",
      "Goyn Mandi_26-08-05_Appfolio_1.jpg",
      "IMG_4532.jpg",
    ]) {
      expect(narrows("Mandi Goyn", file), file).toBe(false);
    }
  });
});

describe("parseGuestFindBody", () => {
  const base = { name: "Mandi Goyn", guestKey: GUEST };

  it("accepts a name with exactly one of spsEventId and query", () => {
    expect(parseGuestFindBody({ ...base, spsEventId: SPS_EVT.toUpperCase(), label: " Mandi " })).toEqual({
      ok: true,
      value: { nameWords: ["mandi", "goyn"], spsEventId: SPS_EVT, eventId: null, query: null, anywhere: null, guestKey: GUEST, label: "Mandi" },
    });
    expect(parseGuestFindBody({ ...base, query: "Appfolio photos", date: "2026-08-05" })).toEqual({
      ok: true,
      value: {
        nameWords: ["mandi", "goyn"],
        spsEventId: null,
        eventId: null,
        query: { tokens: ["appfolio"], date: "2026-08-05" },
        anywhere: null,
        guestKey: GUEST,
        label: null,
      },
    });
  });

  it("refuses every other shape as bad_request", () => {
    for (const b of [
      null,
      [],
      "x",
      { ...base, spsEventId: SPS_EVT, query: "Appfolio" }, // both
      { ...base }, // neither
      { ...base, spsEventId: null, query: null },
      { ...base, name: "M", spsEventId: SPS_EVT },
      { ...base, name: "x".repeat(121), spsEventId: SPS_EVT },
      { ...base, name: "-- ''", spsEventId: SPS_EVT },
      { ...base, name: 42, spsEventId: SPS_EVT },
      { ...base, spsEventId: "nope" },
      { ...base, query: "A" },
      { ...base, query: "x".repeat(201) },
      { ...base, query: "Appfolio", date: "2026-02-30" },
      { ...base, spsEventId: SPS_EVT, date: "08/05/2026" },
      { ...base, spsEventId: SPS_EVT, guestKey: "mandi@example.com" },
      { ...base, spsEventId: SPS_EVT, guestKey: "short" },
      { ...base, spsEventId: SPS_EVT, label: "x".repeat(81) },
      { ...base, spsEventId: SPS_EVT, label: 7 },
    ]) {
      const parsed = parseGuestFindBody(b);
      expect(parsed.ok, JSON.stringify(b)).toBe(false);
      if (!parsed.ok) expect(parsed.code, JSON.stringify(b)).toBe("bad_request");
    }
  });

  it("refuses a query that names no event as too_broad, as event-search does", () => {
    expect(parseGuestFindBody({ ...base, query: "my photos" })).toMatchObject({ ok: false, code: "too_broad" });
  });
});

describe("anywherePattern", () => {
  it("is the name's words between ilike wildcards, nothing of the guest's own", () => {
    expect(anywherePattern(["gwen", "fretenborough"])).toBe("%gwen%fretenborough%");
  });
});
