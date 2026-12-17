import { sql } from "../db";
import type { Db } from "../lib/db-types";
import { HttpError } from "../errors";
import { normalizeName } from "../lib/text";
import { pickEntityMatch, type EntityCandidate } from "./entity.matching";

export type EntityKind = "self" | "person" | "place" | "organization" | "event" | "project" | "object" | "concept" | "other";

export type Entity = {
  id: string;
  type: EntityKind;
  name: string;
  normalized_name: string;
  aliases: string[];
  description: string | null;
  attributes: Record<string, unknown>;
  memory_count: number;
  last_mentioned_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

/** Memory counts only include memories that have not been deleted. */
const entityColumns = (db: Db) => db`
  e.id, e.type, e.name, e.normalized_name, e.aliases, e.description, e.attributes, e.created_at, e.updated_at,
  (SELECT count(*)::int FROM memory_entities me JOIN memories m ON m.id = me.memory_id AND m.deleted_at IS NULL WHERE me.entity_id = e.id) AS memory_count,
  (SELECT max(m.created_at) FROM memory_entities me JOIN memories m ON m.id = me.memory_id AND m.deleted_at IS NULL WHERE me.entity_id = e.id) AS last_mentioned_at
`;

export const entityRepository = {
  /** The single entity that stands for the user ("me"). */
  async ensureSelf(db: Db, userId: string) {
    const [self] = await db<{ id: string }[]>`
      INSERT INTO entities (user_id, type, name, normalized_name, description)
      VALUES (${userId}, 'self', 'Me', 'me', 'The account owner')
      ON CONFLICT (user_id) WHERE type = 'self' AND deleted_at IS NULL DO UPDATE SET updated_at = entities.updated_at
      RETURNING id
    `;
    return self!.id;
  },

  async findMatch(db: Db, userId: string, type: string, name: string, aliases: string[]) {
    const names = [name, ...aliases];
    const candidates = await db<(EntityCandidate & { name: string })[]>`
      SELECT id, type, name, normalized_name, aliases FROM entities
      WHERE user_id = ${userId} AND deleted_at IS NULL AND type <> 'self'
        AND (normalized_name = ANY(${names}::text[]) OR aliases && ${names}::text[])
      LIMIT 20
    `;
    return pickEntityMatch(candidates, type, name, aliases);
  },

  async insert(db: Db, userId: string, entity: { type: string; name: string; normalizedName: string; aliases: string[]; description: string | null }) {
    const [row] = await db<{ id: string; created: boolean }[]>`
      INSERT INTO entities (user_id, type, name, normalized_name, aliases, description)
      VALUES (${userId}, ${entity.type}, ${entity.name}, ${entity.normalizedName}, ${entity.aliases}::text[], ${entity.description})
      ON CONFLICT (user_id, type, normalized_name) WHERE deleted_at IS NULL DO UPDATE SET updated_at = entities.updated_at
      RETURNING id, (xmax = 0) AS created
    `;
    return row!;
  },

  /** Adds new aliases and fills an empty description. Never overwrites what is already known. */
  async enrich(db: Db, id: string, aliases: string[], description: string | null) {
    await db`
      UPDATE entities SET
        aliases = ARRAY(SELECT DISTINCT a FROM unnest(aliases || ${aliases}::text[]) AS a WHERE a <> normalized_name),
        description = COALESCE(description, ${description}),
        updated_at = NOW()
      WHERE id = ${id}
    `;
  },

  async linkMemory(db: Db, link: { memoryId: string; entityId: string; userId: string; role: string | null }) {
    await db`
      INSERT INTO memory_entities (memory_id, entity_id, user_id, role)
      VALUES (${link.memoryId}, ${link.entityId}, ${link.userId}, ${link.role})
      ON CONFLICT (memory_id, entity_id) DO UPDATE SET role = COALESCE(memory_entities.role, EXCLUDED.role)
    `;
  },

  async unlinkMemory(db: Db, memoryId: string) {
    await db`DELETE FROM memory_entities WHERE memory_id = ${memoryId}`;
  },

  /** Most-mentioned entities, given to the extractor so it reuses their names. */
  known(db: Db, userId: string, limit = 40) {
    return db<{ name: string; type: string }[]>`
      SELECT e.name, e.type
      FROM entities e
      JOIN memory_entities me ON me.entity_id = e.id
      JOIN memories m ON m.id = me.memory_id AND m.deleted_at IS NULL
      WHERE e.user_id = ${userId} AND e.deleted_at IS NULL AND e.type <> 'self'
      GROUP BY e.id
      ORDER BY count(*) DESC, max(m.created_at) DESC
      LIMIT ${limit}
    `;
  },

  forMemory(db: Db, memoryIds: string[]) {
    return db<{ memory_id: string; id: string; type: EntityKind; name: string; role: string | null }[]>`
      SELECT me.memory_id, e.id, e.type, e.name, me.role
      FROM memory_entities me JOIN entities e ON e.id = me.entity_id AND e.deleted_at IS NULL
      WHERE me.memory_id = ANY(${memoryIds}::uuid[])
      ORDER BY e.type = 'self', e.name
    `;
  },

  list(userId: string, filters: { type?: EntityKind; q?: string; limit: number; offset: number }) {
    const q = filters.q ? normalizeName(filters.q) : "";
    return sql<Entity[]>`
      SELECT ${entityColumns(sql)}
      FROM entities e
      WHERE e.user_id = ${userId} AND e.deleted_at IS NULL
        ${filters.type ? sql`AND e.type = ${filters.type}` : sql``}
        ${q ? sql`AND (e.normalized_name ILIKE ${"%" + q.replace(/[\\%_]/g, "\\$&") + "%"} OR ${q} = ANY(e.aliases) OR similarity(e.normalized_name, ${q}) > 0.4)` : sql``}
      ORDER BY ${q ? sql`similarity(e.normalized_name, ${q}) DESC,` : sql``} memory_count DESC, e.name
      LIMIT ${filters.limit} OFFSET ${filters.offset}
    `;
  },

  async get(db: Db, userId: string, id: string) {
    const [entity] = await db<Entity[]>`SELECT ${entityColumns(db)} FROM entities e WHERE e.id = ${id} AND e.user_id = ${userId} AND e.deleted_at IS NULL`;
    return entity;
  },

  async update(userId: string, id: string, input: { name?: string; type?: EntityKind; description?: string | null; aliases?: string[] }) {
    const changes: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const normalized = normalizeName(input.name);
      if (!normalized) throw new HttpError(400, "Entity name must contain letters or numbers");
      changes.name = input.name.trim();
      changes.normalized_name = normalized;
    }
    if (input.type !== undefined) changes.type = input.type;
    if (input.description !== undefined) changes.description = input.description;
    if (input.aliases !== undefined) changes.aliases = [...new Set(input.aliases.map(normalizeName).filter(Boolean))];
    if (Object.keys(changes).length === 0) return this.get(sql, userId, id);
    try {
      const [updated] = await sql<{ id: string }[]>`
        UPDATE entities SET ${sql(changes as never)}, updated_at = NOW()
        WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL AND type <> 'self'
        RETURNING id
      `;
      return updated ? this.get(sql, userId, id) : undefined;
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        throw new HttpError(409, "Another entity already has this name and type. Merge them instead.");
      }
      throw error;
    }
  },

  /** Removes a wrongly extracted entity: its memory links and relationships go with it. */
  async remove(userId: string, id: string) {
    return sql.begin(async (tx) => {
      const [deleted] = await tx<{ id: string }[]>`
        UPDATE entities SET deleted_at = NOW(), updated_at = NOW()
        WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL AND type <> 'self'
        RETURNING id
      `;
      if (!deleted) return false;
      await tx`DELETE FROM memory_entities WHERE entity_id = ${id}`;
      await tx`DELETE FROM relationships WHERE source_entity_id = ${id} OR target_entity_id = ${id}`;
      return true;
    });
  },

  /**
   * Folds `sourceId` into `targetId`: memory links, relationships and names move to the target,
   * and the source is retired with merged_into_id pointing at the target.
   */
  async merge(userId: string, sourceId: string, targetId: string) {
    if (sourceId === targetId) throw new HttpError(400, "Cannot merge an entity into itself");
    return sql.begin(async (tx) => {
      const rows = await tx<{ id: string; type: string; name: string; normalized_name: string; aliases: string[]; description: string | null }[]>`
        SELECT id, type, name, normalized_name, aliases, description FROM entities
        WHERE id IN (${sourceId}, ${targetId}) AND user_id = ${userId} AND deleted_at IS NULL
        FOR UPDATE
      `;
      const source = rows.find((row) => row.id === sourceId);
      const target = rows.find((row) => row.id === targetId);
      if (!source || !target) throw new HttpError(404, "Entity not found");
      if (source.type === "self") throw new HttpError(400, "The 'me' entity can only be a merge target");

      await tx`
        INSERT INTO memory_entities (memory_id, entity_id, user_id, role)
        SELECT memory_id, ${targetId}, user_id, role FROM memory_entities WHERE entity_id = ${sourceId}
        ON CONFLICT (memory_id, entity_id) DO NOTHING
      `;
      await tx`DELETE FROM memory_entities WHERE entity_id = ${sourceId}`;

      const edges = await tx<{ id: string; source_entity_id: string; target_entity_id: string; type: string }[]>`
        SELECT id, source_entity_id, target_entity_id, type FROM relationships
        WHERE user_id = ${userId} AND (source_entity_id = ${sourceId} OR target_entity_id = ${sourceId})
      `;
      for (const edge of edges) {
        const from = edge.source_entity_id === sourceId ? targetId : edge.source_entity_id;
        const to = edge.target_entity_id === sourceId ? targetId : edge.target_entity_id;
        if (from === to) {
          await tx`DELETE FROM relationships WHERE id = ${edge.id}`;
          continue;
        }
        const [existing] = await tx<{ id: string }[]>`
          SELECT id FROM relationships
          WHERE user_id = ${userId} AND source_entity_id = ${from} AND target_entity_id = ${to} AND type = ${edge.type} AND id <> ${edge.id}
        `;
        if (existing) {
          await tx`
            INSERT INTO relationship_sources (relationship_id, memory_id)
            SELECT ${existing.id}, memory_id FROM relationship_sources WHERE relationship_id = ${edge.id}
            ON CONFLICT DO NOTHING
          `;
          await tx`DELETE FROM relationships WHERE id = ${edge.id}`;
        } else {
          await tx`UPDATE relationships SET source_entity_id = ${from}, target_entity_id = ${to}, updated_at = NOW() WHERE id = ${edge.id}`;
        }
      }

      const aliases = target.type === "self" ? [] : [source.normalized_name, ...source.aliases];
      await tx`
        UPDATE entities SET
          aliases = ARRAY(SELECT DISTINCT a FROM unnest(aliases || ${aliases}::text[]) AS a WHERE a <> normalized_name),
          description = COALESCE(description, ${source.description}),
          updated_at = NOW()
        WHERE id = ${targetId}
      `;
      await tx`UPDATE entities SET deleted_at = NOW(), merged_into_id = ${targetId}, updated_at = NOW() WHERE id = ${sourceId}`;
      return this.get(tx, userId, targetId);
    });
  },
};
