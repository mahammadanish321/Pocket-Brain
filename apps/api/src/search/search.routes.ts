import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/auth.service";
import { relationshipRepository } from "../relationships/relationship.repository";
import { contextSchema, graphQuery, searchSchema } from "./search.schemas";
import type { SearchService } from "./search.service";

export function registerSearchRoutes(app: FastifyInstance, search: SearchService) {
  /** Hybrid search: keyword + semantic + entity + relationship signals, fused into one ranking. */
  app.post("/api/memories/search", async (request) => {
    const auth = await authenticate(request);
    return search.search(auth.userId, searchSchema.parse(request.body));
  });

  /** A compact context bundle (memories, entities, connections, prompt-ready text) for an AI assistant. */
  app.post("/api/memories/context", async (request) => {
    const auth = await authenticate(request);
    return search.context(auth.userId, contextSchema.parse(request.body));
  });

  /** Relationship traversal: the entity's neighbourhood up to `depth` hops. */
  app.get("/api/entities/:id/graph", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { depth } = graphQuery.parse(request.query);
    const graph = await relationshipRepository.graph(auth.userId, id, depth);
    if (!graph) return reply.code(404).send({ error: "Entity not found" });
    return graph;
  });
}
