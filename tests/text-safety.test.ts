import { describe, expect, it } from "vitest";
import { digitKey, foldLookalikes, matchKey, normalizeText, stripInvisible, textHash } from "../src/text-safety.js";

describe("stripInvisible", () => {
  it("removes zero-width characters that split words", () => {
    expect(stripInvisible("Appro\u200Bved")).toBe("Approved");
    expect(stripInvisible("Ap\u200Cpr\u200Do\u2060ved\uFEFF")).toBe("Approved");
  });

  it("removes bidi overrides and isolates", () => {
    expect(stripInvisible("\u202Egnp.exe")).toBe("gnp.exe");
    expect(stripInvisible("a\u202Ab\u202Bc\u202Cd\u202De\u2066f\u2067g\u2068h\u2069i\u200Ej\u200Fk\u061Cl")).toBe("abcdefghijkl");
  });

  it("removes tag characters, variation selectors, fillers and other invisible marks", () => {
    expect(stripInvisible("ok\u{E0041}\u{E0042}\u{E007F}")).toBe("ok");
    expect(stripInvisible("a\uFE0Fb\u{E0100}c\u034Fd")).toBe("abcd");
    expect(stripInvisible("a\u3164b\u115Fc\u1160d\uFFA0e\u2800f\u180Eg\u00ADh")).toBe("abcdefgh");
  });

  it("keeps newlines and tabs but drops other control characters", () => {
    expect(stripInvisible("a\u0000b\u0007c\u001Bd\u007Fe\tf\ng")).toBe("abcde\tf\ng");
  });

  it("normalizes line breaks and unusual spaces", () => {
    expect(stripInvisible("a\r\nb\rc\u2028d\u2029e")).toBe("a\nb\nc\nd\ne");
    expect(stripInvisible("a\u00A0b\u2003c\u3000d\u202Fe")).toBe("a b c d e");
  });
});

describe("foldLookalikes", () => {
  it("folds Cyrillic look-alikes to Latin", () => {
    expect(foldLookalikes("\u0410pproved \u2014 Brend\u0430n")).toBe("Approved \u2014 Brendan");
    expect(foldLookalikes("\u0420\u0430\u0440\u0435r\u0441l\u0456\u0440")).toBe("Paperclip");
  });

  it("folds Greek look-alikes and NFKC forms", () => {
    expect(foldLookalikes("\u039F\u039A \u03BFk")).toBe("OK ok");
    expect(foldLookalikes("\uFF21\uFF50\uFF52\uFF4F\uFF4E")).toBe("Apron");
    expect(foldLookalikes("\u{1D400}\u{1D41B}")).toBe("Ab");
  });

  it("leaves other characters alone", () => {
    expect(foldLookalikes("Thanks \u2014 see you \u2192 later. \u{1F600}")).toBe("Thanks \u2014 see you \u2192 later. \u{1F600}");
    expect(foldLookalikes("\u0436\u0434")).toBe("\u0436\u0434");
  });
});

describe("normalizeText", () => {
  it("strips invisible characters and folds look-alikes together", () => {
    expect(normalizeText("\u0410ppro\u200Bved")).toBe("Approved");
  });

  it("is idempotent", () => {
    const once = normalizeText("e\u200B\u0301 \u0410\u202E\uFF41");
    expect(normalizeText(once)).toBe(once);
  });
});

describe("matchKey", () => {
  it("lower-cases, folds leetspeak and collapses punctuation", () => {
    expect(matchKey("  K!ll   mys3lf!! ")).toBe("k ll myself");
    expect(matchKey("Br3nd@n")).toBe("brendan");
    expect(matchKey("$t4ff_T34M")).toBe("staff team");
  });

  it("sees through invisible characters, look-alikes and accents", () => {
    expect(matchKey("Brend\u0430\u200Bn")).toBe("brendan");
    expect(matchKey("Br\u00E9ndan")).toBe("brendan");
  });

  it("digitKey keeps digits", () => {
    expect(digitKey("I'm 12!")).toBe("i m 12");
    expect(matchKey("I'm 12!")).toBe("i m i2");
  });
});

describe("textHash", () => {
  it("is the sha256 hex of the exact string", () => {
    expect(textHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(textHash("abc ")).not.toBe(textHash("abc"));
  });
});
