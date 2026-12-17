import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, type AuthContext } from "../auth/auth.service";
import { memoryRepository } from "./memory.repository";
import type { Actor, MemoryService } from "./memory.service";
import { createMemorySchema, idParams, listMemoriesQuery, reprocessSchema, updateMemorySchema } from "./memory.schemas";

export const actorOf = (auth: AuthContext): Actor => ({ userId: auth.userId, apiKeyId: auth.apiKeyId });

export function registerMemoryRoutes(app: FastifyInstance, memories: MemoryService) {
  app.get("/api/memories", async (request) => {
    const actor = actorOf(await authenticate(request));
    return memories.list(actor, listMemoriesQuery.parse(request.query));
  });

  /** 201 created, 202 accepted (wait: false), or 200 when the same content is already stored. */
  app.post("/api/memories", async (request, reply) => {
    const actor = actorOf(await authenticate(request));
    const result = await memories.create(actor, createMemorySchema.parse(request.body));
    const code = result.status === "duplicate" ? 200 : result.status === "accepted" ? 202 : 201;
    return reply.code(code).send({
      status: result.status,
      memory: result.memory,
      ...(result.status === "duplicate" ? { duplicate_of: result.memory.id } : {}),
      processing: result.processing,
    });
  });

  app.get("/api/memories/:id", async (request, reply) => {
    const actor = actorOf(await authenticate(request));
    const { id } = idParams.parse(request.params);
    const memory = await memories.get(actor, id);
    if (!memory) return reply.code(404).send({ error: "Memory not found" });
    return memory;
  });

  app.patch("/api/memories/:id", async (request, reply) => {
    const actor = actorOf(await authenticate(request));
    const { id } = idParams.parse(request.params);
    const result = await memories.update(actor, id, updateMemorySchema.parse(request.body));
    if (!result) return reply.code(404).send({ error: "Memory not found" });
    return result;
  });

  app.delete("/api/memories/:id", async (request, reply) => {
    const actor = actorOf(await authenticate(request));
    const { id } = idParams.parse(request.params);
    if (!(await memories.remove(actor, id))) return reply.code(404).send({ error: "Memory not found" });
    return reply.code(204).send();
  });

  app.get("/api/memories/:id/history", async (request, reply) => {
    const actor = actorOf(await authenticate(request));
    const { id } = idParams.parse(request.params);
    const history = await memories.history(actor, id);
    if (history.length === 0) return reply.code(404).send({ error: "Memory not found" });
    return history;
  });

  /** Re-runs AI processing, e.g. after a failure or for memories saved before AI was configured. */
  app.post("/api/memories/:id/reprocess", async (request, reply) => {
    const actor = actorOf(await authenticate(request));
    const { id } = idParams.parse(request.params);
    const options = reprocessSchema.parse(request.body ?? undefined);
    const result = await memories.reprocess(actor, id, options);
    if (!result) return reply.code(404).send({ error: "Memory not found" });
    return reply.code(options.wait ? 200 : 202).send(result);
  });

  app.post("/api/memories/search", async (request) => {
    const auth = await authenticate(request);
    const input = z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(100).default(20) }).parse(request.body);
    return memoryRepository.keywordSearch(auth.userId, input.query, input.limit);
  });

  app.post("/api/memories/context", async (request) => {
    const auth = await authenticate(request);
    const input = z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(20).default(8) }).parse(request.body);
    const results = await memoryRepository.keywordSearch(auth.userId, input.query, input.limit);
    return {
      query: input.query,
      context: results.map((memory) => ({
        id: memory.id, title: memory.title, content: memory.content, category: memory.category, tags: memory.tags, source: memory.source,
      })),
      memory_count: results.length,
    };
  });
}
