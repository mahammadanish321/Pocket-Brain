import type { FastifyInstance } from "fastify";
import { authenticate, type AuthContext } from "../auth/auth.service";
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
}
