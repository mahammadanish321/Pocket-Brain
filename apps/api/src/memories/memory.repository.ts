import type { Sql, TransactionSql } from "postgres";

export type Db = Sql | TransactionSql;
import { sql } from "../db";

export const memoryRepository = {
  create(userId: string, input: { title?: string; content: string; category?: string; tags?: string[]; source?: string; metadata?: object }, db: Db = sql) {
    return db<Memory[]>`
      INSERT INTO memories (user_id, title, content, category, tags, source, metadata)
      VALUES (${userId}, ${input.title ?? null}, ${input.content}, ${input.category ?? null}, ${input.tags ?? []}, ${input.source ?? null}, ${db.json((input.metadata ?? {}) as never)})
      RETURNING *
    `;
  },
  list(userId: string, limit = 20) {
    return sql<Memory[]>`
      SELECT * FROM memories
      WHERE user_id = ${userId} AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT ${limit}
    `;
  },
  get(userId: string, id: string) {
    return sql<Memory[]>`SELECT * FROM memories WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`;
  },
  search(userId: string, query: string, limit = 20) {
    return sql<Memory[]>`
      SELECT * FROM memories
      WHERE user_id = ${userId} AND deleted_at IS NULL
        AND (to_tsvector('english', coalesce(title,'') || ' ' || content) @@ plainto_tsquery('english', ${query})
             OR title ILIKE ${`%${query}%`} OR content ILIKE ${`%${query}%`})
      ORDER BY ts_rank(to_tsvector('english', coalesce(title,'') || ' ' || content), plainto_tsquery('english', ${query})) DESC,
               updated_at DESC LIMIT ${limit}
    `;
  },
  async update(userId: string, id: string, input: { title?: string; content?: string; category?: string; tags?: string[]; source?: string; metadata?: object }) {
    return sql.begin(async (tx) => {
      const [existing] = await tx<Memory[]>`SELECT * FROM memories WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1 FOR UPDATE`;
      if (!existing) return [];
      await tx`
        INSERT INTO memory_history (memory_id, user_id, previous_content, content, source, metadata)
        VALUES (${id}, ${userId}, ${existing.content}, ${input.content ?? existing.content}, ${input.source ?? existing.source}, ${tx.json((input.metadata ?? existing.metadata ?? {}) as never)})
      `;
      return tx<Memory[]>`
      UPDATE memories SET
        title = COALESCE(${input.title ?? null}, title),
        content = COALESCE(${input.content ?? null}, content),
        category = COALESCE(${input.category ?? null}, category),
        tags = COALESCE(${input.tags ?? null}, tags),
        source = COALESCE(${input.source ?? null}, source),
        metadata = CASE WHEN ${input.metadata ? true : false} THEN ${sql.json(input.metadata ?? {})} ELSE metadata END,
        version = version + 1,
        updated_at = NOW()
      WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL
      RETURNING *
    `;
    });
  },
  async remove(userId: string, id: string) {
    return sql<Memory[]>`UPDATE memories SET deleted_at = NOW(), updated_at = NOW() WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL RETURNING *`;
  },
};

export type Memory = {
  id: string; user_id: string; title: string | null; content: string; category: string | null;
  tags: string[]; source: string | null; metadata: object; version: number; deleted_at: string | null;
  created_at: string; updated_at: string;
};
