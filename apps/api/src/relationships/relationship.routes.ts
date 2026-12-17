import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/auth.service";
import { relationshipRepository } from "./relationship.repository";

export function registerRelationshipRoutes(app: FastifyInstance) {
  app.get("/api/relationships", async (request) => {
    const auth = await authenticate(request);
    const query = z.object({
      entity_id: z.uuid().optional(),
      type: z.string().trim().min(1).max(60).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(request.query);
    return relationshipRepository.list(auth.userId, { entityId: query.entity_id, type: query.type, limit: query.limit, offset: query.offset });
  });

  app.delete("/api/relationships/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    if (!(await relationshipRepository.remove(auth.userId, id))) return reply.code(404).send({ error: "Relationship not found" });
    return reply.code(204).send();
  });
}
