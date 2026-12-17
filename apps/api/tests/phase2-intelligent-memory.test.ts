import { FakeAi, createUser, hasTestDatabase, startApp } from "./helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const ai = new FakeAi();
let ctx: Awaited<ReturnType<typeof startApp>>;
let alice: Awaited<ReturnType<typeof createUser>>;
let bob: Awaited<ReturnType<typeof createUser>>;

ai.script("Smart India Hackathon", {
  title: "Hackathon second place",
  summary: "The user won second place at the Smart India Hackathon with Rahul Sharma.",
  category: "Achievements",
  tags: ["Hackathon", "award"],
  occurred_at: "2026-12-12",
  entities: [
    { name: "Smart India Hackathon", type: "event", description: "National hackathon", aliases: ["SIH"], role: "event" },
    { name: "Rahul Sharma", type: "person", description: "Teammate", aliases: ["Ronny"], role: "teammate" },
    { name: "Kolkata", type: "place", role: "location" },
  ],
  relationships: [
    { source: "me", target: "Smart India Hackathon", type: "Participated In", confidence: 0.9 },
    { source: "Rahul Sharma", target: "Smart India Hackathon", type: "participated_in" },
    { source: "Smart India Hackathon", target: "Kolkata", type: "took_place_in" },
    { source: "Nobody Mentioned", target: "Kolkata", type: "lives_in" },
  ],
});
ai.script("Ronny helped me", {
  category: "achievements",
  entities: [{ name: "Ronny", type: "person", role: "helper" }, { name: "SIH", type: "event" }],
  relationships: [{ source: "Ronny", target: "me", type: "helped" }],
});
ai.script("biryani", {
  category: "Food",
  entities: [{ name: "Rahul Sharma", type: "person" }],
  relationships: [{ source: "Rahul Sharma", target: "me", type: "cooked_for" }],
});

describe.skipIf(!hasTestDatabase)("Phase 2: intelligent memory", () => {
  beforeAll(async () => {
    ctx = await startApp(ai);
    alice = await createUser(ctx.app, "alice@example.com");
    bob = await createUser(ctx.app, "bob@example.com");
  });
  afterAll(async () => {
    await ctx?.app.close();
  });

  let hackathonId: string;
  let rahulId: string;

  test("saving a memory extracts a category, entities and relationships, and keeps the original text", async () => {
    const content = "Last Saturday I joined the Smart India Hackathon in Kolkata with Rahul Sharma and we won second place.";
    const { status, body } = await alice.request("POST", "/api/memories", { content, tags: ["Personal"] });
    expect(status).toBe(201);
    hackathonId = body.memory.id;

    expect(body.memory.content).toBe(content);
    expect(body.memory.title).toBe("Hackathon second place");
    expect(body.memory.summary).toContain("second place");
    expect(body.memory.category).toBe("Achievements");
    expect(body.memory.tags.sort()).toEqual(["award", "hackathon", "personal"]);
    expect(new Date(body.memory.occurred_at).toISOString().slice(0, 10)).toBe("2026-12-12");
    expect(body.memory.processing_status).toBe("complete");
    expect(body.memory.api_key_id).toBe(alice.apiKeyId);

    expect(body.processing.category).toMatchObject({ name: "Achievements", created: true });
    expect(body.processing.entities.map((e: { name: string }) => e.name).sort()).toEqual(["Kolkata", "Rahul Sharma", "Smart India Hackathon"]);
    expect(body.processing.entities.every((e: { created: boolean }) => e.created)).toBe(true);
    // The edge to an unknown entity ("Nobody Mentioned") is dropped; type names are normalised.
    expect(body.processing.relationships).toEqual([
      { source: "me", type: "participated_in", target: "Smart India Hackathon" },
      { source: "Rahul Sharma", type: "participated_in", target: "Smart India Hackathon" },
      { source: "Smart India Hackathon", type: "took_place_in", target: "Kolkata" },
    ]);
    // "me" is linked as the author.
    expect(body.memory.entities.map((e: { type: string }) => e.type)).toContain("self");
    rahulId = body.processing.entities.find((e: { name: string }) => e.name === "Rahul Sharma").id;
  });

  test("an existing category is reused, whatever its capitalisation", async () => {
    const { status, body } = await alice.request("POST", "/api/memories", { content: "Ronny helped me fix the SIH demo bug at 3am." });
    expect(status).toBe(201);
    expect(body.processing.category).toMatchObject({ name: "Achievements", created: false });
    const categories = (await alice.request("GET", "/api/categories")).body;
    expect(categories).toHaveLength(1);
    expect(categories[0]).toMatchObject({ name: "Achievements", memory_count: 2 });
  });

  test("entities are matched by alias instead of duplicated", async () => {
    const people = (await alice.request("GET", "/api/entities?type=person")).body;
    expect(people.map((p: { name: string }) => p.name)).toEqual(["Rahul Sharma"]);
    expect(people[0]).toMatchObject({ id: rahulId, memory_count: 2 });
    const events = (await alice.request("GET", "/api/entities?type=event")).body;
    expect(events).toHaveLength(1);
  });

  test("the extractor is told about existing categories and entities", () => {
    const last = ai.extractCalls.at(-1)!;
    expect(last.context.categories).toEqual(["Achievements"]);
    expect(last.context.knownEntities).toContainEqual({ name: "Rahul Sharma", type: "person" });
  });

  test("an entity's page shows its relationships and memories", async () => {
    const { status, body } = await alice.request("GET", `/api/entities/${rahulId}`);
    expect(status).toBe(200);
    expect(body.aliases).toContain("ronny");
    expect(body.memories).toHaveLength(2);
    const edges = body.relationships.map((r: { source: { name: string }; type: string; target: { name: string } }) => `${r.source.name} ${r.type} ${r.target.name}`);
    expect(edges.sort()).toEqual(["Rahul Sharma helped Me", "Rahul Sharma participated_in Smart India Hackathon"]);
  });

  test("exact duplicates are detected instead of stored twice", async () => {
    const { status, body } = await alice.request("POST", "/api/memories", {
      content: "  last saturday I joined the Smart India Hackathon in Kolkata   with Rahul Sharma and we won second place. ",
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "duplicate", duplicate_of: hackathonId });
    expect((await alice.request("GET", "/api/memories")).body).toHaveLength(2);
  });

  test("near-duplicates are flagged but still saved", async () => {
    const { status, body } = await alice.request("POST", "/api/memories", {
      content: "I joined the Smart India Hackathon in Kolkata with Rahul Sharma and we won second place.", extract: false,
    });
    expect(status).toBe(201);
    expect(body.processing.possible_duplicates[0]).toMatchObject({ id: hackathonId });
    expect(body.processing.possible_duplicates[0].similarity).toBeGreaterThan(0.9);
    await alice.request("DELETE", `/api/memories/${body.memory.id}`);
  });

  test("users never see each other's memories, categories or entities", async () => {
    expect((await bob.request("GET", "/api/memories")).body).toEqual([]);
    expect((await bob.request("GET", "/api/categories")).body).toEqual([]);
    expect((await bob.request("GET", "/api/entities")).body).toEqual([]);
    expect((await bob.request("GET", `/api/entities/${rahulId}`)).status).toBe(404);
    expect((await bob.request("GET", `/api/memories/${hackathonId}`)).status).toBe(404);
    expect((await bob.request("PATCH", `/api/memories/${hackathonId}`, { title: "hijack" })).status).toBe(404);
    // Same content is not a duplicate across users.
    const own = await bob.request("POST", "/api/memories", { content: "Ronny helped me fix the SIH demo bug at 3am.", extract: false });
    expect(own.status).toBe(201);
  });

  test("editing content keeps history, re-extracts, and rebuilds the graph for that memory", async () => {
    const before = await alice.request("GET", `/api/memories/${hackathonId}`);
    const { status, body } = await alice.request("PATCH", `/api/memories/${hackathonId}`, {
      content: "Rahul Sharma cooked biryani for me after the hackathon.",
    });
    expect(status).toBe(200);
    expect(body.memory.version).toBe(before.body.version + 1);
    // Fields the client or a previous run set are not overwritten by the new extraction.
    expect(body.memory.title).toBe("Hackathon second place");
    expect(body.memory.category).toBe("Achievements");
    expect(body.processing.relationships).toEqual([{ source: "Rahul Sharma", type: "cooked_for", target: "me" }]);

    const history = (await alice.request("GET", `/api/memories/${hackathonId}/history`)).body;
    expect(history.map((h: { change_type: string }) => h.change_type)).toEqual(["created", "updated"]);
    expect(history[1].previous_content).toContain("Smart India Hackathon");
    expect(history[1].version).toBe(2);

    // Kolkata was only mentioned by the old text, so it no longer has memories or live edges.
    const place = (await alice.request("GET", "/api/entities?type=place")).body[0];
    expect(place.memory_count).toBe(0);
    const edges = (await alice.request("GET", `/api/relationships?entity_id=${place.id}`)).body;
    expect(edges).toEqual([]);
  });

  test("deleting a memory hides the relationships only it asserted", async () => {
    const ronny = await alice.request("POST", "/api/memories", { content: "Ronny helped me move house in Salt Lake." });
    expect(ronny.status).toBe(201);
    const helpedBefore = (await alice.request("GET", `/api/relationships?entity_id=${rahulId}&type=helped`)).body;
    expect(helpedBefore[0].memory_ids).toHaveLength(2);

    expect((await alice.request("DELETE", `/api/memories/${ronny.body.memory.id}`)).status).toBe(204);
    const helpedAfter = (await alice.request("GET", `/api/relationships?entity_id=${rahulId}&type=helped`)).body;
    expect(helpedAfter[0].memory_ids).toHaveLength(1);

    const history = (await alice.request("GET", `/api/memories/${ronny.body.memory.id}/history`)).body;
    expect(history.at(-1).change_type).toBe("deleted");
  });

  test("an AI outage still saves the memory, marked failed, and reprocessing recovers it", async () => {
    ai.failExtract = true;
    const saved = await alice.request("POST", "/api/memories", { content: "The biryani at Arsalan with Rahul Sharma was perfect." });
    ai.failExtract = false;
    expect(saved.status).toBe(201);
    expect(saved.body.memory.processing_status).toBe("failed");
    expect(saved.body.memory.processing_error).toContain("fake extraction outage");

    const failed = (await alice.request("GET", "/api/memories?status=failed")).body;
    expect(failed.map((m: { id: string }) => m.id)).toContain(saved.body.memory.id);

    const retried = await alice.request("POST", `/api/memories/${saved.body.memory.id}/reprocess`);
    expect(retried.status).toBe(200);
    expect(retried.body.memory.processing_status).toBe("complete");
    expect(retried.body.memory.category).toBe("Food");
    expect(retried.body.processing.category).toMatchObject({ name: "Food", created: true });
  });

  test("wait: false returns 202 at once and processes in the background", async () => {
    const { status, body } = await alice.request("POST", "/api/memories", { content: "Biryani night with Rahul Sharma again.", wait: false });
    expect(status).toBe(202);
    expect(body.memory.processing_status).toBe("pending");
    let memory = body.memory;
    for (let i = 0; i < 50 && memory.processing_status === "pending"; i++) {
      await Bun.sleep(20);
      memory = (await alice.request("GET", `/api/memories/${body.memory.id}`)).body;
    }
    expect(memory.processing_status).toBe("complete");
  });

  test("duplicate entities can be merged", async () => {
    const { body: created } = await alice.request("POST", "/api/memories", { content: "Coffee with R. Sharma.", extract: false });
    const [temp] = (await ctx.sql`
      INSERT INTO entities (user_id, type, name, normalized_name) SELECT user_id, 'person', 'R. Sharma', 'r. sharma' FROM memories WHERE id = ${created.memory.id}
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    const tempId = temp!.id;
    await ctx.sql`INSERT INTO memory_entities (memory_id, entity_id, user_id) SELECT id, ${tempId}, user_id FROM memories WHERE id = ${created.memory.id}`;

    const merged = await alice.request("POST", `/api/entities/${tempId}/merge`, { into: rahulId });
    expect(merged.status).toBe(200);
    expect(merged.body.aliases).toContain("r. sharma");
    expect((await alice.request("GET", `/api/entities/${tempId}`)).status).toBe(404);
    const rahul = (await alice.request("GET", `/api/entities/${rahulId}`)).body;
    expect(rahul.memories.map((m: { id: string }) => m.id)).toContain(created.memory.id);
  });

  test("categories can be managed and validation errors are 400s", async () => {
    const created = await alice.request("POST", "/api/categories", { name: "travel  plans" });
    expect(created.status).toBe(201);
    expect(created.body.name).toBe("Travel plans");
    expect((await alice.request("POST", "/api/categories", { name: "TRAVEL PLANS" })).status).toBe(409);
    expect((await alice.request("PATCH", `/api/categories/${created.body.id}`, { name: "Trips" })).body.slug).toBe("trips");
    expect((await alice.request("POST", "/api/memories", { content: "" })).status).toBe(400);
    expect((await alice.request("GET", "/api/memories/not-a-uuid")).status).toBe(400);
  });
});

describe.skipIf(!hasTestDatabase)("Phase 2 without an AI provider", () => {
  test("memories are saved and marked skipped", async () => {
    const { app } = await startApp(null);
    const user = await createUser(app, "carol@example.com");
    const { status, body } = await user.request("POST", "/api/memories", { content: "No AI here.", category: "notes" });
    expect(status).toBe(201);
    expect(body.memory).toMatchObject({ processing_status: "skipped", category: "Notes" });
    await app.close();
  });
});
