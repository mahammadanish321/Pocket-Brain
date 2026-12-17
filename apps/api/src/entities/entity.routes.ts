import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/auth.service";
import { sql } from "../db";
import { memoryColumns, type Memory } from "../memories/memory.repository";
import { relationshipRepository } from "../relationships/relationship.repository";
import { entityRepository } from "./entity.repository";

const ENTITY_KINDS = ["self", "person", "place", "organization", "event", "project", "object", "concept", "other"] as const;
const idParams = z.object({ id: z.uuid() });

export function registerEntityRoutes(app: FastifyInstance) {
  app.get("/api/entities", async (request) => {
    const auth = await authenticate(request);
    const query = z.object({
      type: z.enum(ENTITY_KINDS).optional(),
      q: z.string().trim().min(1).max(120).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(request.query);
    return entityRepository.list(auth.userId, query);
  });

  /** The entity with its relationships and the memories that mention it. */
  app.get("/api/entities/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = idParams.parse(request.params);
    const { memory_limit } = z.object({ memory_limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(request.query);
    const entity = await entityRepository.get(sql, auth.userId, id);
    if (!entity) return reply.code(404).send({ error: "Entity not found" });
    const [relationships, memories] = await Promise.all([
      relationshipRepository.forEntities(sql, auth.userId, [id]),
      sql<(Memory & { role: string | null })[]>`
        SELECT ${memoryColumns(sql)}, me.role
        FROM memory_entities me
        JOIN memories m ON m.id = me.memory_id AND m.deleted_at IS NULL
        LEFT JOIN categories c ON c.id = m.category_id
        WHERE me.entity_id = ${id} AND m.user_id = ${auth.userId}
        ORDER BY coalesce(m.occurred_at, m.created_at) DESC
        LIMIT ${memory_limit}
      `,
    ]);
    return { ...entity, relationships, memories };
  });

  app.patch("/api/entities/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = idParams.parse(request.params);
    const input = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      type: z.enum(ENTITY_KINDS).exclude(["self"]).optional(),
      description: z.string().trim().max(500).nullable().optional(),
      aliases: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    }).parse(request.body);
    const entity = await entityRepository.update(auth.userId, id, input);
    if (!entity) return reply.code(404).send({ error: "Entity not found" });
    return entity;
  });

  app.delete("/api/entities/:id", async (request, reply) => {
    const auth = await authenticate(request);
    const { id } = idParams.parse(request.params);
    if (!(await entityRepository.remove(auth.userId, id))) return reply.code(404).send({ error: "Entity not found" });
    return reply.code(204).send();
  });

  /** Merge a duplicate entity (this one) into another; its memories and relationships move over. */
  app.post("/api/entities/:id/merge", async (request) => {
    const auth = await authenticate(request);
    const { id } = idParams.parse(request.params);
    const { into } = z.object({ into: z.uuid() }).parse(request.body);
    return entityRepository.merge(auth.userId, id, into);
  });
}
