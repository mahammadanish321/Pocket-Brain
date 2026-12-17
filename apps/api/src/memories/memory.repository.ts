import { sql } from "../db";
import { toVectorLiteral, type Db } from "../lib/db-types";

export type { Db } from "../lib/db-types";

export type ProcessingStatus = "pending" | "complete" | "failed" | "skipped";

export type Memory = {
  id: string;
  user_id: string;
  title: string | null;
  content: string;
  summary: string | null;
  category: string | null;
  category_id: string | null;
  tags: string[];
  source: string | null;
  metadata: Record<string, unknown>;
  occurred_at: Date | null;
  version: number;
  content_hash: string | null;
  processing_status: ProcessingStatus;
  processing_error: string | null;
  processed_at: Date | null;
  embedding_model: string | null;
  api_key_id: string | null;
  created_at: Date;
  updated_at: Date;
};

export type HistoryEntry = {
  id: string;
  version: number | null;
  change_type: "created" | "updated" | "deleted" | "reprocessed";
  previous_content: string | null;
  content: string;
  source: string | null;
  metadata: Record<string, unknown>;
  api_key_id: string | null;
  created_at: Date;
};

/** Every memory column except the embedding vector, with the category name joined in. Expects aliases m and c. */
export const memoryColumns = (db: Db) => db`
  m.id, m.user_id, m.title, m.content, m.summary, c.name AS category, m.category_id, m.tags, m.source, m.metadata,
  m.occurred_at, m.version, m.content_hash, m.processing_status, m.processing_error, m.processed_at,
  m.embedding_model, m.api_key_id, m.created_at, m.updated_at
`;

/** Columns a client may change directly. Derived fields (summary, embedding, ...) go through applyProcessing. */
export type EditableMemoryFields = Partial<{
  title: string | null;
  content: string;
  content_hash: string;
  category_id: string | null;
  tags: string[];
  source: string | null;
  metadata: Record<string, unknown>;
  occurred_at: Date | null;
  processing_status: ProcessingStatus;
}>;

export const memoryRepository = {
  async insert(db: Db, row: {
    userId: string; title: string | null; content: string; contentHash: string; categoryId: string | null;
    tags: string[]; source: string | null; metadata: Record<string, unknown>; occurredAt: Date | null; apiKeyId: string | null;
  }) {
    const [created] = await db<{ id: string }[]>`
      INSERT INTO memories (user_id, title, content, content_hash, category_id, tags, source, metadata, occurred_at, api_key_id)
      VALUES (${row.userId}, ${row.title}, ${row.content}, ${row.contentHash}, ${row.categoryId}, ${row.tags},
              ${row.source}, ${db.json(row.metadata as never)}, ${row.occurredAt}, ${row.apiKeyId})
      RETURNING id
    `;
    return created!.id;
  },

  async get(db: Db, userId: string, id: string, options: { forUpdate?: boolean } = {}) {
    const [memory] = await db<Memory[]>`
      SELECT ${memoryColumns(db)}
      FROM memories m LEFT JOIN categories c ON c.id = m.category_id
      WHERE m.id = ${id} AND m.user_id = ${userId} AND m.deleted_at IS NULL
      ${options.forUpdate ? db`FOR UPDATE OF m` : db``}
    `;
    return memory;
  },

  list(userId: string, filters: { limit: number; offset: number; categoryId?: string; tag?: string; status?: ProcessingStatus }) {
    return sql<Memory[]>`
      SELECT ${memoryColumns(sql)}
      FROM memories m LEFT JOIN categories c ON c.id = m.category_id
      WHERE m.user_id = ${userId} AND m.deleted_at IS NULL
        ${filters.categoryId ? sql`AND m.category_id = ${filters.categoryId}` : sql``}
        ${filters.tag ? sql`AND ${filters.tag} = ANY(m.tags)` : sql``}
        ${filters.status ? sql`AND m.processing_status = ${filters.status}` : sql``}
      ORDER BY m.updated_at DESC
      LIMIT ${filters.limit} OFFSET ${filters.offset}
    `;
  },

  /** Full-text plus substring match on title and content. */
  keywordSearch(userId: string, query: string, limit: number) {
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    return sql<Memory[]>`
      SELECT ${memoryColumns(sql)}
      FROM memories m LEFT JOIN categories c ON c.id = m.category_id
      WHERE m.user_id = ${userId} AND m.deleted_at IS NULL
        AND (to_tsvector('english', coalesce(m.title, '') || ' ' || m.content) @@ websearch_to_tsquery('english', ${query})
             OR m.title ILIKE ${pattern} OR m.content ILIKE ${pattern})
      ORDER BY ts_rank(to_tsvector('english', coalesce(m.title, '') || ' ' || m.content), websearch_to_tsquery('english', ${query})) DESC,
               m.updated_at DESC
      LIMIT ${limit}
    `;
  },

  async findByHash(db: Db, userId: string, hash: string, excludeId?: string) {
    const [match] = await db<{ id: string }[]>`
      SELECT id FROM memories
      WHERE user_id = ${userId} AND content_hash = ${hash} AND deleted_at IS NULL
        ${excludeId ? db`AND id <> ${excludeId}` : db``}
      ORDER BY created_at LIMIT 1
    `;
    return match;
  },

  /** Nearest memories by cosine similarity, at or above minSimilarity. */
  findSimilar(db: Db, userId: string, embedding: number[], options: { limit: number; minSimilarity: number; excludeId?: string }) {
    const vector = toVectorLiteral(embedding);
    return db<{ id: string; title: string | null; content: string; similarity: number }[]>`
      SELECT id, title, left(content, 200) AS content, (1 - (embedding <=> ${vector}::vector))::float8 AS similarity
      FROM memories
      WHERE user_id = ${userId} AND deleted_at IS NULL AND embedding IS NOT NULL
        ${options.excludeId ? db`AND id <> ${options.excludeId}` : db``}
        AND 1 - (embedding <=> ${vector}::vector) >= ${options.minSimilarity}
      ORDER BY embedding <=> ${vector}::vector
      LIMIT ${options.limit}
    `;
  },

  /** A client edit: bumps the version. */
  async update(db: Db, userId: string, id: string, fields: EditableMemoryFields) {
    const values: Record<string, unknown> = { ...fields };
    if (fields.metadata) values.metadata = db.json(fields.metadata as never);
    await db`
      UPDATE memories SET ${db(values as never)}, version = version + 1, updated_at = NOW()
      WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL
    `;
  },

  /**
   * Writes AI-derived data. Fills title, category and date only when they are empty, so a
   * client's own values are never overwritten; summary, embedding and processing state are derived and replaced.
   */
  async applyProcessing(db: Db, id: string, result: {
    status: ProcessingStatus; error: string | null; embedding: number[] | null; embeddingModel: string | null;
    summary: string | null | undefined; title: string | null; categoryId: string | null; occurredAt: Date | null; addTags: string[];
  }) {
    await db`
      UPDATE memories SET
        processing_status = ${result.status},
        processing_error = ${result.error},
        processed_at = NOW(),
        embedding = ${result.embedding ? toVectorLiteral(result.embedding) : null}::vector,
        embedding_model = ${result.embedding ? result.embeddingModel : null},
        summary = ${result.summary === undefined ? db`summary` : result.summary},
        title = COALESCE(title, ${result.title}),
        category_id = COALESCE(category_id, ${result.categoryId}),
        occurred_at = COALESCE(occurred_at, ${result.occurredAt}),
        tags = ARRAY(SELECT DISTINCT unnest(tags || ${result.addTags}::text[]))
      WHERE id = ${id}
    `;
  },

  async markFailed(db: Db, id: string, error: string) {
    await db`UPDATE memories SET processing_status = 'failed', processing_error = ${error}, processed_at = NOW() WHERE id = ${id}`;
  },

  async softDelete(db: Db, userId: string, id: string) {
    const [deleted] = await db<{ id: string; version: number }[]>`
      UPDATE memories SET deleted_at = NOW(), updated_at = NOW(), version = version + 1
      WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL
      RETURNING id, version
    `;
    return deleted;
  },

  async addHistory(db: Db, entry: {
    memoryId: string; userId: string; version: number; changeType: HistoryEntry["change_type"];
    previousContent: string | null; content: string; source: string | null; metadata: Record<string, unknown>;
    apiKeyId: string | null; snapshot: Memory | null;
  }) {
    await db`
      INSERT INTO memory_history (memory_id, user_id, version, change_type, previous_content, content, source, metadata, api_key_id, snapshot)
      VALUES (${entry.memoryId}, ${entry.userId}, ${entry.version}, ${entry.changeType}, ${entry.previousContent}, ${entry.content},
              ${entry.source}, ${db.json(entry.metadata as never)}, ${entry.apiKeyId}, ${entry.snapshot ? db.json(entry.snapshot as never) : null})
    `;
  },

  /** Includes deleted memories, so the history of a deletion stays readable. */
  history(userId: string, memoryId: string) {
    return sql<HistoryEntry[]>`
      SELECT h.id, h.version, h.change_type, h.previous_content, h.content, h.source, h.metadata, h.api_key_id, h.created_at
      FROM memory_history h
      JOIN memories m ON m.id = h.memory_id AND m.user_id = ${userId}
      WHERE h.memory_id = ${memoryId}
      ORDER BY h.created_at, h.version
    `;
  },
};
