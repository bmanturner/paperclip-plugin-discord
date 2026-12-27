import { describe, expect, it } from "vitest";
import { DUPLICATE_SCORE_THRESHOLD, duplicateScore, matchWords, rankDuplicates } from "../src/duplicate-match.js";

describe("matchWords", () => {
  it("ignores case, punctuation, links and common words, and matches word forms", () => {
    expect([...matchWords("The App CRASHES when I'm opening Settings! https://example.com/settings")]).toEqual(["crash", "open", "sett"]);
    expect(matchWords("crashed, crash; settings & setting")).toEqual(new Set(["crash", "sett"]));
  });

  it("finds nothing in a post made only of report filler", () => {
    expect(matchWords("Bug!! help please, it doesn't work")).toEqual(new Set());
  });
});

describe("duplicateScore", () => {
  it("needs two shared words, however short the posts are", () => {
    expect(duplicateScore(new Set(["login"]), new Set(["login"]))).toBeNull();
    expect(duplicateScore(new Set(["login", "broken"]), new Set(["login", "slow"]))).toBeNull();
    expect(duplicateScore(new Set(["login", "broken"]), new Set(["login", "broken", "android"]))).toBeCloseTo(0.8);
    expect(duplicateScore(new Set(), new Set(["login"]))).toBeNull();
  });
});

describe("rankDuplicates", () => {
  it("keeps the best three at or above the threshold, best first", () => {
    const post = new Set(["crash", "sett", "open", "page"]);
    const others = [
      { item: "weak", words: new Set(["crash", "sett", "a", "b", "c", "d", "e", "f", "g", "h"]) },
      { item: "same", words: new Set(["crash", "sett", "open", "page"]) },
      { item: "close", words: new Set(["crash", "sett", "open", "time"]) },
      { item: "near", words: new Set(["crash", "sett", "time"]) },
      { item: "fair", words: new Set(["crash", "sett", "x", "y"]) },
    ];
    const ranked = rankDuplicates(post, others);
    expect(ranked.map((r) => r.item)).toEqual(["same", "close", "near"]);
    expect(ranked[0]!.score).toBe(1);
    expect(duplicateScore(post, others[0]!.words)!).toBeLessThan(DUPLICATE_SCORE_THRESHOLD);
  });

  it("scores a short summary on the post's title too, keeping the better score", () => {
    const post = matchWords("™ shows as ?? in machine descriptions\nSaw it on Medieval Madness, Attack from Mars, Twilight Zone and Monster Bash.");
    const title = matchWords("™ shows as ?? in machine descriptions");
    const summary = matchWords("Trademark symbols show as ?? in machine descriptions");
    expect(duplicateScore(post, summary)!).toBeLessThan(DUPLICATE_SCORE_THRESHOLD);
    expect(rankDuplicates(post, [{ item: "report", words: summary }])).toEqual([]);
    const ranked = rankDuplicates(post, [{ item: "report", words: summary, titleWords: summary }], title);
    expect(ranked).toEqual([{ item: "report", score: expect.closeTo(0.67, 2) }]);
  });
});
