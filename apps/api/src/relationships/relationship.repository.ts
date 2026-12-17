import { sql } from "../db";
import type { Db } from "../lib/db-types";

export type Relationship = {
  id: string;
  type: string;
  description: string | null;
  confidence: number | null;
  source: { id: string; name: string; type: string };
  target: { id: string; name: string; type: string };
  memory_ids: string[];
  created_at: Date;
  updated_at: Date;
};

/** A relationship is visible while at least one memory that asserted it still exists. */
export const liveEdge = (db: Db) => db`
  EXISTS (
    SELECT 1 FROM relationship_sources rs JOIN memories m ON m.id = rs.memory_id AND m.deleted_at IS NULL
    WHERE rs.relationship_id = r.id
  )
`;

const relationshipSelect = (db: Db) => db`
  SELECT r.id, r.type, r.description, r.confidence, r.created_at, r.updated_at,
         json_build_object('id', s.id, 'name', s.name, 'type', s.type) AS source,
         json_build_object('id', t.id, 'name', t.name, 'type', t.type) AS target,
         ARRAY(
           SELECT rs.memory_id FROM relationship_sources rs JOIN memories m ON m.id = rs.memory_id AND m.deleted_at IS NULL
           WHERE rs.relationship_id = r.id ORDER BY rs.created_at
         ) AS memory_ids
  FROM relationships r
  JOIN entities s ON s.id = r.source_entity_id AND s.deleted_at IS NULL
  JOIN entities t ON t.id = r.target_entity_id AND t.deleted_at IS NULL
`;

export const relationshipRepository = {
  /** Creates the edge or strengthens an existing one, and records this memory as evidence for it. */
  async upsert(db: Db, userId: string, edge: {
    sourceId: string; targetId: string; type: string; description: string | null; confidence: number | null; memoryId: string;
  }) {
    const [row] = await db<{ id: string }[]>`
      INSERT INTO relationships (user_id, source_entity_id, target_entity_id, type, description, confidence)
      VALUES (${userId}, ${edge.sourceId}, ${edge.targetId}, ${edge.type}, ${edge.description}, ${edge.confidence})
      ON CONFLICT (user_id, source_entity_id, target_entity_id, type) DO UPDATE SET
        description = COALESCE(relationships.description, EXCLUDED.description),
        confidence = GREATEST(relationships.confidence, EXCLUDED.confidence),
        updated_at = NOW()
      RETURNING id
    `;
    await db`
      INSERT INTO relationship_sources (relationship_id, memory_id) VALUES (${row!.id}, ${edge.memoryId})
      ON CONFLICT DO NOTHING
    `;
    return row!.id;
  },

  /** Drops this memory's evidence, then any of the user's relationships left without evidence. */
  async detachMemory(db: Db, userId: string, memoryId: string) {
    await db`DELETE FROM relationship_sources WHERE memory_id = ${memoryId}`;
    await db`
      DELETE FROM relationships r
      WHERE r.user_id = ${userId}
        AND NOT EXISTS (SELECT 1 FROM relationship_sources rs WHERE rs.relationship_id = r.id)
    `;
  },

  list(userId: string, filters: { entityId?: string; type?: string; limit: number; offset: number }) {
    return sql<Relationship[]>`
      ${relationshipSelect(sql)}
      WHERE r.user_id = ${userId} AND ${liveEdge(sql)}
        ${filters.entityId ? sql`AND (r.source_entity_id = ${filters.entityId} OR r.target_entity_id = ${filters.entityId})` : sql``}
        ${filters.type ? sql`AND r.type = ${filters.type}` : sql``}
      ORDER BY r.updated_at DESC
      LIMIT ${filters.limit} OFFSET ${filters.offset}
    `;
  },

  /** Live edges touching any of the given entities. */
  forEntities(db: Db, userId: string, entityIds: string[], limit = 100) {
    if (entityIds.length === 0) return Promise.resolve([] as Relationship[]);
    return db<Relationship[]>`
      ${relationshipSelect(db)}
      WHERE r.user_id = ${userId} AND ${liveEdge(db)}
        AND (r.source_entity_id = ANY(${entityIds}::uuid[]) OR r.target_entity_id = ANY(${entityIds}::uuid[]))
      ORDER BY r.confidence DESC NULLS LAST, r.updated_at DESC
      LIMIT ${limit}
    `;
  },

  async remove(userId: string, id: string) {
    const [deleted] = await sql<{ id: string }[]>`DELETE FROM relationships WHERE id = ${id} AND user_id = ${userId} RETURNING id`;
    return Boolean(deleted);
  },

  /**
   * The neighbourhood of an entity up to `depth` hops over live edges. The user's own "me" node
   * is included when reached but never walked through, since it connects to everything.
   */
  async graph(userId: string, entityId: string, depth: number) {
    const nodes = await sql<{ id: string; name: string; type: string; depth: number }[]>`
      WITH RECURSIVE walk(entity_id, depth) AS (
        SELECT e.id, 0 FROM entities e WHERE e.id = ${entityId} AND e.user_id = ${userId} AND e.deleted_at IS NULL
        UNION
        SELECT CASE WHEN r.source_entity_id = w.entity_id THEN r.target_entity_id ELSE r.source_entity_id END, w.depth + 1
        FROM walk w
        JOIN entities we ON we.id = w.entity_id
        JOIN relationships r ON r.user_id = ${userId} AND (r.source_entity_id = w.entity_id OR r.target_entity_id = w.entity_id)
        WHERE w.depth < ${depth} AND (w.depth = 0 OR we.type <> 'self') AND ${liveEdge(sql)}
      )
      SELECT e.id, e.name, e.type, min(w.depth)::int AS depth
      FROM walk w JOIN entities e ON e.id = w.entity_id AND e.deleted_at IS NULL
      GROUP BY e.id
      ORDER BY depth, e.name
      LIMIT 200
    `;
    if (nodes.length === 0) return null;
    const ids = nodes.map((node) => node.id);
    const edges = await sql<Relationship[]>`
      ${relationshipSelect(sql)}
      WHERE r.user_id = ${userId} AND ${liveEdge(sql)}
        AND r.source_entity_id = ANY(${ids}::uuid[]) AND r.target_entity_id = ANY(${ids}::uuid[])
      ORDER BY r.updated_at DESC
      LIMIT 500
    `;
    return { root: entityId, depth, nodes, edges };
  },
};
