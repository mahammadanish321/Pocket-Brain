import { describe, expect, test } from "bun:test";
import { normalizeQuery } from "../lib/text";
import { fuseRankings, relevance } from "./ranking";

describe("rank fusion", () => {
  test("agreement between signals beats a single first place", () => {
    const ranked = fuseRankings({ keyword: ["a", "b", "c"], semantic: ["d", "e", "c"] });
    expect(ranked[0]!.id).toBe("c");
    expect(ranked[0]!.matched_by).toEqual(["keyword", "semantic"]);
  });

  test("graph-only hits rank below direct entity hits at the same position", () => {
    const ranked = fuseRankings({ graph: ["g"], entity: ["e"] });
    expect(ranked.map((hit) => hit.id)).toEqual(["e", "g"]);
  });

  test("ties go to the more recent memory", () => {
    const ranked = fuseRankings({ keyword: ["old"], semantic: ["new"] }, new Map([["old", 1], ["new", 2]]));
    expect(ranked.map((hit) => hit.id)).toEqual(["new", "old"]);
  });

  test("relevance is 1 for first place in every signal", () => {
    const [top] = fuseRankings({ keyword: ["x"], semantic: ["x"], entity: ["x"], graph: ["x"] });
    expect(relevance(top!.score)).toBe(1);
  });
});

test("queries are reduced to lowercase words", () => {
  expect(normalizeQuery("What do I know about Ronny?!")).toBe("what do i know about ronny");
});
