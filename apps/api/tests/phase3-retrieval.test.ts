import { FakeAi, createUser, hasTestDatabase, startApp } from "./helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const ai = new FakeAi();
let ctx: Awaited<ReturnType<typeof startApp>>;
let dave: Awaited<ReturnType<typeof createUser>>;
const ids: Record<string, string> = {};

ai.script("Smart India Hackathon", {
  title: "Hackathon second place", category: "Achievements", tags: ["hackathon"], occurred_at: "2026-12-12",
  summary: "The user won second place at the Smart India Hackathon with Rahul Sharma.",
  entities: [
    { name: "Smart India Hackathon", type: "event", aliases: ["SIH"], description: "National hackathon" },
    { name: "Rahul Sharma", type: "person", aliases: ["Ronny"], description: "Friend and teammate" },
    { name: "Kolkata", type: "place" },
  ],
  relationships: [
    { source: "me", target: "Smart India Hackathon", type: "participated_in" },
    { source: "Rahul Sharma", target: "Smart India Hackathon", type: "participated_in" },
    { source: "Smart India Hackathon", target: "Kolkata", type: "took_place_in" },
  ],
});
ai.script("Rust programming book", {
  category: "Learning", tags: ["books", "rust"], occurred_at: "2026-06-01",
  entities: [{ name: "Rahul Sharma", type: "person" }, { name: "The Rust Programming Language", type: "object" }],
  relationships: [{ source: "Rahul Sharma", target: "The Rust Programming Language", type: "recommended" }],
});
ai.script("biryani from Arsalan", {
  category: "Food", tags: ["food"], occurred_at: "2025-01-10",
  entities: [{ name: "Arsalan", type: "place" }],
  relationships: [{ source: "me", target: "Arsalan", type: "likes" }],
});
ai.script("trams", { category: "Travel", entities: [{ name: "Kolkata", type: "place" }] });
ai.script("Deployed NoteMind", { category: "Work", entities: [{ name: "NoteMind", type: "project" }] });
ai.script("built NoteMind together", {
  category: "Work",
  entities: [{ name: "Rahul Sharma", type: "person" }, { name: "NoteMind", type: "project" }],
  relationships: [{ source: "Rahul Sharma", target: "NoteMind", type: "works_on" }, { source: "me", target: "NoteMind", type: "works_on" }],
});

const memories = {
  hackathon: "I won second place at the Smart India Hackathon in Kolkata with Rahul Sharma.",
  rustBook: "Rahul Sharma recommended a Rust programming book to me.",
  biryani: "My favourite food is biryani from Arsalan.",
  trams: "Kolkata trams are slow but charming.",
  deploy: "Deployed NoteMind to production on Friday.",
  builtTogether: "Rahul Sharma and I built NoteMind together.",
};

type Hit = { id: string; matched_by: string[]; related_via: string[]; similarity: number | null; category: string; relevance: number };
const search = async (body: object) => (await dave.request("POST", "/api/memories/search", body)).body as {
  results: Hit[]; matched_entities: Array<{ name: string }>; warnings: string[];
};
const names = (hits: Hit[]) => hits.map((hit) => Object.entries(ids).find(([, id]) => id === hit.id)?.[0]);

describe.skipIf(!hasTestDatabase)("Phase 3: retrieval", () => {
  beforeAll(async () => {
    ctx = await startApp(ai);
    dave = await createUser(ctx.app, "dave@example.com");
    for (const [key, content] of Object.entries(memories)) {
      const { status, body } = await dave.request("POST", "/api/memories", { content });
      expect(status).toBe(201);
      ids[key] = body.memory.id;
    }
  });
  afterAll(async () => {
    await ctx?.app.close();
  });

  test("keyword search finds exact words", async () => {
    const { results } = await search({ query: "biryani", mode: "keyword" });
    expect(names(results)).toEqual(["biryani"]);
    expect(results[0]!.matched_by).toEqual(["keyword"]);
  });

  test("keyword search treats a natural question as any-of its words", async () => {
    const { results } = await search({ query: "which programming books did someone recommend?", mode: "keyword" });
    expect(names(results)[0]).toBe("rustBook");
  });

  test("semantic search ranks by meaning and drops weak matches", async () => {
    const { results } = await search({ query: "slow charming trams in kolkata", mode: "semantic" });
    expect(names(results)).toEqual(["trams"]);
    expect(results[0]!.similarity).toBeGreaterThan(0.6);
    expect(results[0]!.matched_by).toEqual(["semantic"]);
  });

  test("an alias in the question finds the entity, its memories, and memories one relationship away", async () => {
    const { results, matched_entities } = await search({ query: "what do I know about ronny?" });
    expect(matched_entities.map((entity) => entity.name)).toEqual(["Rahul Sharma"]);

    const found = names(results);
    expect(found).toEqual(expect.arrayContaining(["hackathon", "rustBook", "builtTogether", "deploy"]));
    // Arsalan and the trams are only connected through "me" or two hops away.
    expect(found).not.toContain("biryani");
    expect(found).not.toContain("trams");

    const deploy = results.find((hit) => hit.id === ids.deploy)!;
    expect(deploy.matched_by).toEqual(["graph"]);
    expect(deploy.related_via).toEqual(["NoteMind"]);
    // Direct mentions outrank memories found only through the graph.
    expect(found.indexOf("deploy")).toBe(found.length - 1);
  });

  test("a first name alone finds a person, and several signals agreeing ranks highest", async () => {
    const { results, matched_entities } = await search({ query: "rahul" });
    expect(matched_entities.map((entity) => entity.name)).toEqual(["Rahul Sharma"]);
    for (const hit of results.slice(0, 3)) expect(hit.matched_by).toEqual(expect.arrayContaining(["keyword", "entity"]));
    expect(results[0]!.relevance).toBeGreaterThan(results.at(-1)!.relevance);
  });

  test("time filters use when it happened, and a plain end date includes that day", async () => {
    const { results } = await search({ query: "rahul", from: "2026-01-01", to: "2026-06-01" });
    expect(names(results)).toEqual(["rustBook"]);
  });

  test("category and tag filters apply to every signal", async () => {
    const work = await search({ query: "rahul", category: "work" });
    expect(new Set(work.results.map((hit) => hit.category))).toEqual(new Set(["Work"]));
    expect(names(work.results).sort()).toEqual(["builtTogether", "deploy"]);

    expect(names((await search({ query: "rahul", tags: ["rust"] })).results)).toEqual(["rustBook"]);

    const unknown = await search({ query: "rahul", category: "no such category" });
    expect(unknown.results).toEqual([]);
    expect(unknown.warnings[0]).toContain("No category");
  });

  test("the context bundle gives memories, entities and connections within a size limit", async () => {
    const { status, body } = await dave.request("POST", "/api/memories/context", { query: "hackathon with ronny", limit: 5 });
    expect(status).toBe(200);
    expect(body.memories[0].id).toBe(ids.hackathon);
    expect(body.entities[0].name).toBe("Rahul Sharma");
    expect(body.entities.map((entity: { name: string }) => entity.name)).toContain("Smart India Hackathon");
    expect(body.relationships).toContainEqual(expect.objectContaining({ source: "User", type: "participated_in", target: "Smart India Hackathon" }));
    expect(body.text).toContain('Rahul Sharma (person, also "ronny"): Friend and teammate');
    expect(body.text).toContain("User participated in Smart India Hackathon");
    expect(body.text).toContain("[2026-12-12] Hackathon second place:");

    const small = (await dave.request("POST", "/api/memories/context", { query: "rahul", limit: 10, max_chars: 500 })).body;
    expect(small.memory_count).toBeGreaterThanOrEqual(1);
    expect(small.truncated).toBe(true);
    expect(small.text.length).toBeLessThanOrEqual(600);
  });

  test("graph traversal walks relationships but never through the user's own node", async () => {
    const rahul = (await dave.request("GET", "/api/entities?type=person")).body[0];
    const { status, body } = await dave.request("GET", `/api/entities/${rahul.id}/graph?depth=3`);
    expect(status).toBe(200);
    const depth = Object.fromEntries(body.nodes.map((node: { name: string; depth: number }) => [node.name, node.depth]));
    expect(depth).toMatchObject({ "Rahul Sharma": 0, "Smart India Hackathon": 1, NoteMind: 1, "The Rust Programming Language": 1, Kolkata: 2, Me: 2 });
    expect(depth).not.toHaveProperty("Arsalan");
    expect(body.edges.length).toBeGreaterThanOrEqual(5);

    const shallow = (await dave.request("GET", `/api/entities/${rahul.id}/graph?depth=1`)).body;
    expect(shallow.nodes.map((node: { name: string }) => node.name)).not.toContain("Kolkata");
  });

  test("deleted memories disappear from every signal", async () => {
    await dave.request("DELETE", `/api/memories/${ids.trams}`);
    expect((await search({ query: "trams" })).results).toEqual([]);
    expect((await search({ query: "slow charming trams in kolkata", mode: "semantic" })).results).toEqual([]);
  });

  test("another user's search sees none of this", async () => {
    const erin = await createUser(ctx.app, "erin@example.com");
    const { body } = await erin.request("POST", "/api/memories/search", { query: "what do I know about ronny?" });
    expect(body.results).toEqual([]);
    expect(body.matched_entities).toEqual([]);
    expect((await erin.request("GET", `/api/entities/${ids.hackathon}/graph`)).status).toBe(404);
  });
});

describe.skipIf(!hasTestDatabase)("Phase 3 without an AI provider", () => {
  test("search still works on keywords and entities, and says semantic search is off", async () => {
    const { app } = await startApp(null);
    const frank = await createUser(app, "frank@example.com");
    await frank.request("POST", "/api/memories", { content: "Frank's bicycle needs new brakes." });
    const { body } = await frank.request("POST", "/api/memories/search", { query: "bicycle brakes" });
    expect(body.results).toHaveLength(1);
    expect(body.warnings[0]).toContain("Semantic search is off");
    await app.close();
  });
});
