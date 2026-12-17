import { describe, expect, test } from "bun:test";
import { extractionSchema } from "../ai/types";
import { pickEntityMatch } from "../entities/entity.matching";
import { contentHash, mergeTags, normalizeName, normalizeRelationshipType, parseDate, slugify } from "../lib/text";


describe("text normalisation", () => {
  test("entity names", () => {
    expect(normalizeName("  The  Smart_India Hackathon! ")).toBe("smart india hackathon");
    expect(normalizeName("শিক্ষা")).toBe("শিক্ষা");
  });

  test("category slugs treat case and spacing as the same category", () => {
    expect(slugify(" Work  Life ")).toBe(slugify("work-life"));
    expect(slugify("Personal Growth")).toBe("personal-growth");
    expect(slugify("শিক্ষা")).toBe("শিক্ষা");
    expect(slugify("!!!")).toBe("");
  });

  test("content hash ignores case and whitespace", () => {
    expect(contentHash(" I like  TypeScript ")).toBe(contentHash("i like typescript"));
    expect(contentHash("I like TypeScript")).not.toBe(contentHash("I like JavaScript"));
  });

  test("tags, relationship types and dates", () => {
    expect(mergeTags(["Coding", "#ai"], ["coding", "machine learning"])).toEqual(["coding", "ai", "machine-learning"]);
    expect(normalizeRelationshipType("Works At")).toBe("works_at");
    expect(parseDate("2026-12-12")?.toISOString()).toBe("2026-12-12T00:00:00.000Z");
    expect(parseDate("yesterday")).toBeNull();
    expect(parseDate("0001-01-01")).toBeNull();
  });
});

describe("extraction validation", () => {
  test("keeps valid entities and drops malformed ones instead of failing", () => {
    const parsed = extractionSchema.parse({
      title: "", summary: "ok", category: null, tags: "not-an-array", occurred_at: 5,
      entities: [{ name: "Rahul", type: "person" }, { name: "", type: "person" }, { type: "place" }, { name: "Mars", type: "planet" }],
      relationships: [{ source: "me", target: "Rahul", type: "friend_of", confidence: 3 }, { source: "me" }],
    });
    expect(parsed.title).toBeNull();
    expect(parsed.tags).toBeNull();
    expect(parsed.occurred_at).toBeNull();
    expect(parsed.entities).toEqual([
      { name: "Rahul", type: "person" },
      { name: "Mars", type: "other" },
    ]);
    expect(parsed.relationships).toEqual([{ source: "me", target: "Rahul", type: "friend_of", confidence: null }]);
  });

  test("a non-object response becomes an empty extraction", () => {
    expect(() => extractionSchema.parse("nope")).toThrow();
    expect(extractionSchema.parse({}).entities).toEqual([]);
  });
});

describe("entity matching", () => {
  const rahul = { id: "1", type: "person", normalized_name: "rahul sharma", aliases: ["ronny"] };
  const sihEvent = { id: "2", type: "event", normalized_name: "smart india hackathon", aliases: ["sih"] };

  test("same type: exact name, then alias", () => {
    expect(pickEntityMatch([rahul], "person", "rahul sharma", [])?.id).toBe("1");
    expect(pickEntityMatch([rahul], "person", "ronny", [])?.id).toBe("1");
    expect(pickEntityMatch([rahul], "person", "rahul", ["ronny"])?.id).toBe("1");
  });

  test("a different type only matches on the exact name when it is the only candidate", () => {
    expect(pickEntityMatch([sihEvent], "organization", "smart india hackathon", [])?.id).toBe("2");
    expect(pickEntityMatch([sihEvent], "organization", "sih", [])).toBeUndefined();
    const sihOrg = { ...sihEvent, id: "3", type: "project" };
    expect(pickEntityMatch([sihEvent, sihOrg], "organization", "smart india hackathon", [])).toBeUndefined();
  });
});
