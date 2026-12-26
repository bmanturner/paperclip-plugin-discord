import { describe, expect, it } from "vitest";
import { imitatedName } from "../src/lookalike-names.js";

const PROTECTED = ["Brendan", "Apron Card"];

describe("imitatedName", () => {
  it.each([
    ["Brend\u0430n", "Brendan"], // Cyrillic а
    ["Br3ndan", "Brendan"],
    ["B r e n d a n", "Brendan"],
    ["Bren\u200Bdan", "Brendan"],
    ["Brendan_Official", "Brendan"],
    ["Apron Card Official", "Apron Card"],
    ["apron.card", "Apron Card"],
    ["\u0410pr0n C\u0430rd", "Apron Card"],
    ["M0derator", "moderator"],
    ["Flippd Support", "support"],
    ["ADM1N", "admin"],
  ])("flags %s as imitating %s", (name, expected) => {
    expect(imitatedName([name, "someuser"], PROTECTED)).toBe(expected);
  });

  it("checks the username as well as the display name", () => {
    expect(imitatedName([null, "brendan.dev"], PROTECTED)).toBe("Brendan");
    expect(imitatedName(["Sam", undefined, "apron_card"], PROTECTED)).toBe("Apron Card");
  });

  it("does not flag names that only share part of a protected name", () => {
    expect(imitatedName(["Brenda"], PROTECTED)).toBeNull();
    expect(imitatedName(["Card Collector", "apron_fan"], PROTECTED)).toBeNull();
    expect(imitatedName(["Sam", "sam_1990"], PROTECTED)).toBeNull();
  });

  it("matches short protected names exactly, never by containment", () => {
    expect(imitatedName(["Bo"], ["Bo"])).toBe("Bo");
    expect(imitatedName(["Bobby"], ["Bo"])).toBeNull();
  });

  it("ignores empty names and empty protected names", () => {
    expect(imitatedName([null, undefined, "", "\u200B"], PROTECTED)).toBeNull();
    expect(imitatedName(["Alex"], ["", "!!"])).toBeNull();
  });
});
