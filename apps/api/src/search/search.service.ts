import { sql } from "../db";
import type { AiProvider } from "../ai";
import { categoryRepository } from "../categories/category.repository";
import { entityRepository } from "../entities/entity.repository";
import { toVectorLiteral } from "../lib/db-types";
import { mergeTags, normalizeQuery, parseDate } from "../lib/text";
import { memoryColumns, type Memory } from "../memories/memory.repository";
import { relationshipRepository, type Relationship } from "../relationships/relationship.repository";
import { fuseRankings, relevance, type Signal } from "./ranking";
import type { ContextInput, SearchInput } from "./search.schemas";

export type SearchConfig = {
  /**
   * Semantic hits below this cosine similarity are dropped. With gemini-embedding-2, unrelated text
   * scores about 0.58-0.62 and real matches 0.64+. Tuned on a small sample: override with SEMANTIC_MIN_SIMILARITY.
   */
  minSimilarity: number;
};

export const DEFAULT_SEARCH_CONFIG: SearchConfig = { minSimilarity: 0.63 };

type Filters = { from: Date | null; toExclusive: Date | null; categoryId: string | null; tags: string[]; entityIds: string[] };

type MatchedEntity = { id: string; name: string; type: string };

export type SearchHit = Memory & {
  entities: Array<{ id: string; type: string; name: string; role: string | null }>;
  relevance: number;
  matched_by: Signal[];
  similarity: number | null;
  matched_entities: string[];
  related_via: string[];
};

const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** Shared WHERE clauses for every retrieval signal. Expects the memories alias m. */
const filterSql = (f: Filters) => sql`
  ${f.from ? sql`AND coalesce(m.occurred_at, m.created_at) >= ${f.from}` : sql``}
  ${f.toExclusive ? sql`AND coalesce(m.occurred_at, m.created_at) < ${f.toExclusive}` : sql``}
  ${f.categoryId ? sql`AND m.category_id = ${f.categoryId}` : sql``}
  ${f.tags.length ? sql`AND m.tags && ${f.tags}::text[]` : sql``}
  ${f.entityIds.length ? sql`AND EXISTS (SELECT 1 FROM memory_entities fe WHERE fe.memory_id = m.id AND fe.entity_id = ANY(${f.entityIds}::uuid[]))` : sql``}
`;

/**
 * Full-text search with OR semantics (natural questions rarely contain every word of a memory),
 * ranked by weighted cover density; an exact phrase/substring match ranks first.
 */
function keywordCandidates(userId: string, query: string, k: number, f: Filters) {
  const pattern = `%${escapeLike(query)}%`;
  return sql<{ id: string }[]>`
    WITH q AS (
      SELECT to_tsquery('simple', string_agg(quote_literal(lexeme), ' | ')) AS query
      FROM unnest(tsvector_to_array(to_tsvector('english', ${query}))) AS lexeme
    )
    SELECT m.id
    FROM memories m, q
    WHERE m.user_id = ${userId} AND m.deleted_at IS NULL
      AND (m.search_vector @@ q.query OR m.content ILIKE ${pattern} OR m.title ILIKE ${pattern})
      ${filterSql(f)}
    ORDER BY (m.content ILIKE ${pattern} OR m.title ILIKE ${pattern}) DESC,
             ts_rank_cd(m.search_vector, q.query, 32) DESC NULLS LAST,
             m.updated_at DESC
    LIMIT ${k}
  `;
}

function semanticCandidates(userId: string, embedding: number[], k: number, minSimilarity: number, f: Filters) {
  const vector = toVectorLiteral(embedding);
  return sql<{ id: string; similarity: number }[]>`
    SELECT m.id, (1 - (m.embedding <=> ${vector}::vector))::float8 AS similarity
    FROM memories m
    WHERE m.user_id = ${userId} AND m.deleted_at IS NULL AND m.embedding IS NOT NULL
      AND 1 - (m.embedding <=> ${vector}::vector) >= ${minSimilarity}
      ${filterSql(f)}
    ORDER BY m.embedding <=> ${vector}::vector
    LIMIT ${k}
  `;
}

/**
 * Entities named in the query: a name or alias appearing as words in it (tolerating small typos),
 * or, for people, a first or last name on its own ("rahul" finds "Rahul Sharma").
 */
function matchQueryEntities(userId: string, query: string) {
  const q = normalizeQuery(query);
  const words = [...new Set(q.split(" ").filter((word) => word.length >= 3))];
  if (!q) return Promise.resolve([] as MatchedEntity[]);
  return sql<MatchedEntity[]>`
    SELECT e.id, e.name, e.type FROM (
      SELECT e.*, greatest(
        strict_word_similarity(e.normalized_name, ${q})::float8,
        coalesce((SELECT max(strict_word_similarity(a, ${q}))::float8 FROM unnest(e.aliases) AS a), 0),
        CASE WHEN e.type = 'person' AND EXISTS (
          SELECT 1 FROM unnest(string_to_array(e.normalized_name, ' ')) AS w WHERE length(w) >= 3 AND w = ANY(${words}::text[])
        ) THEN 0.75 ELSE 0 END
      ) AS match_score
      FROM entities e
      WHERE e.user_id = ${userId} AND e.deleted_at IS NULL AND e.type <> 'self'
    ) e
    WHERE e.match_score >= 0.7
    ORDER BY e.match_score DESC, length(e.normalized_name) DESC
    LIMIT 10
  `;
}

/** Memories that mention the query's entities; mentioning more of them ranks higher. */
function entityCandidates(userId: string, entityIds: string[], k: number, f: Filters) {
  return sql<{ id: string; names: string[] }[]>`
    SELECT m.id, array_agg(DISTINCT e.name) AS names
    FROM memory_entities me
    JOIN memories m ON m.id = me.memory_id AND m.deleted_at IS NULL AND m.user_id = ${userId}
    JOIN entities e ON e.id = me.entity_id
    WHERE me.entity_id = ANY(${entityIds}::uuid[]) ${filterSql(f)}
    GROUP BY m.id
    ORDER BY count(DISTINCT me.entity_id) DESC, max(coalesce(m.occurred_at, m.created_at)) DESC
    LIMIT ${k}
  `;
}

/**
 * Relationship traversal: memories about the query entities' direct neighbours in the graph
 * (one hop over live edges). The user's own "me" node is never used as a hop, since it connects everything.
 */
function graphCandidates(userId: string, entityIds: string[], k: number, f: Filters) {
  return sql<{ id: string; via: string[] }[]>`
    WITH neighbors AS (
      SELECT DISTINCT CASE WHEN r.source_entity_id = ANY(${entityIds}::uuid[]) THEN r.target_entity_id ELSE r.source_entity_id END AS entity_id
      FROM relationships r
      WHERE r.user_id = ${userId}
        AND (r.source_entity_id = ANY(${entityIds}::uuid[]) OR r.target_entity_id = ANY(${entityIds}::uuid[]))
        AND EXISTS (
          SELECT 1 FROM relationship_sources rs JOIN memories sm ON sm.id = rs.memory_id AND sm.deleted_at IS NULL
          WHERE rs.relationship_id = r.id
        )
    )
    SELECT m.id, array_agg(DISTINCT e.name) AS via
    FROM neighbors n
    JOIN entities e ON e.id = n.entity_id AND e.deleted_at IS NULL AND e.type <> 'self'
    JOIN memory_entities me ON me.entity_id = n.entity_id
    JOIN memories m ON m.id = me.memory_id AND m.deleted_at IS NULL AND m.user_id = ${userId}
    WHERE n.entity_id <> ALL(${entityIds}::uuid[]) ${filterSql(f)}
    GROUP BY m.id
    ORDER BY count(*) DESC, max(coalesce(m.occurred_at, m.created_at)) DESC
    LIMIT ${k}
  `;
}

/** A plain date as `to` includes the whole day. */
function toExclusive(to: string | undefined) {
  const date = parseDate(to);
  if (!date) return null;
  return new Date(date.getTime() + (/^\d{4}-\d{2}-\d{2}$/.test(to!) ? 86_400_000 : 1));
}

const isoDay = (date: Date | null) => (date ? new Date(date).toISOString().slice(0, 10) : null);

export function createSearchService(ai: AiProvider | null, config: SearchConfig = DEFAULT_SEARCH_CONFIG) {
  async function search(userId: string, input: SearchInput) {
    const warnings: string[] = [];
    let categoryId: string | null = null;
    if (input.category) {
      const category = await categoryRepository.findBySlug(sql, userId, input.category);
      if (!category) return { query: input.query, mode: input.mode, results: [] as SearchHit[], matched_entities: [] as MatchedEntity[], warnings: [`No category named "${input.category}"`] };
      categoryId = category.id;
    }
    const filters: Filters = {
      from: parseDate(input.from), toExclusive: toExclusive(input.to), categoryId,
      tags: mergeTags(input.tags), entityIds: input.entity_ids ?? [],
    };
    const k = Math.max(input.limit * 3, 30);

    const semantic = async () => {
      if (!ai) {
        warnings.push("Semantic search is off: no AI provider is configured.");
        return [];
      }
      try {
        const [vector] = await ai.embed([input.query], "query");
        return semanticCandidates(userId, vector!, k, config.minSimilarity, filters);
      } catch (error) {
        warnings.push(`Semantic search failed: ${(error as Error).message}`);
        return [];
      }
    };

    const [keywordHits, semanticHits, matchedEntities] = await Promise.all([
      input.mode === "semantic" ? [] : keywordCandidates(userId, input.query, k, filters),
      input.mode === "keyword" ? [] : semantic(),
      input.mode === "hybrid" ? matchQueryEntities(userId, input.query) : [],
    ]);
    const seeds = matchedEntities.map((entity) => entity.id);
    const [entityHits, graphHits] = seeds.length
      ? await Promise.all([entityCandidates(userId, seeds, k, filters), graphCandidates(userId, seeds, k, filters)])
      : [[], []];

    const ranked = fuseRankings({
      keyword: keywordHits.map((hit) => hit.id),
      semantic: semanticHits.map((hit) => hit.id),
      entity: entityHits.map((hit) => hit.id),
      graph: graphHits.map((hit) => hit.id),
    }).slice(0, input.limit);

    const ids = ranked.map((hit) => hit.id);
    const [rows, links] = ids.length
      ? await Promise.all([
        sql<Memory[]>`SELECT ${memoryColumns(sql)} FROM memories m LEFT JOIN categories c ON c.id = m.category_id WHERE m.id = ANY(${ids}::uuid[])`,
        entityRepository.forMemory(sql, ids),
      ])
      : [[], []];

    const rowById = new Map(rows.map((row) => [row.id, row]));
    const similarity = new Map(semanticHits.map((hit) => [hit.id, Math.round(hit.similarity * 1000) / 1000]));
    const viaEntity = new Map(entityHits.map((hit) => [hit.id, hit.names]));
    const viaGraph = new Map(graphHits.map((hit) => [hit.id, hit.via]));
    const results: SearchHit[] = ranked.flatMap((hit) => {
      const row = rowById.get(hit.id);
      if (!row) return [];
      return [{
        ...row,
        entities: links.filter((link) => link.memory_id === hit.id).map(({ memory_id: _memoryId, ...entity }) => entity),
        relevance: relevance(hit.score),
        matched_by: hit.matched_by,
        similarity: similarity.get(hit.id) ?? null,
        matched_entities: viaEntity.get(hit.id) ?? [],
        related_via: viaGraph.get(hit.id) ?? [],
      }];
    });

    return { query: input.query, mode: input.mode, results, matched_entities: matchedEntities, warnings };
  }

  /**
   * A compact bundle an assistant can drop into its prompt: the most relevant memories, the entities
   * they involve and the connections between them, plus a ready-to-use `text` rendering within max_chars.
   */
  async function context(userId: string, input: ContextInput) {
    const found = await search(userId, { ...input, mode: "hybrid" });

    const mentions = new Map<string, number>();
    for (const hit of found.results) {
      for (const entity of hit.entities) if (entity.type !== "self") mentions.set(entity.id, (mentions.get(entity.id) ?? 0) + 1);
    }
    const entityIds = [...new Set([
      ...found.matched_entities.map((entity) => entity.id),
      ...[...mentions].sort((a, b) => b[1] - a[1]).map(([id]) => id),
    ])].slice(0, 15);

    type EntityRow = { id: string; name: string; type: string; aliases: string[]; description: string | null };
    const [entities, edges]: [EntityRow[], Relationship[]] = entityIds.length
      ? await Promise.all([
        sql<EntityRow[]>`
          SELECT id, name, type, aliases, description FROM entities
          WHERE id = ANY(${entityIds}::uuid[]) AND user_id = ${userId} AND deleted_at IS NULL
        `,
        relationshipRepository.forEntities(sql, userId, entityIds, 200),
      ])
      : [[], []];
    const order = new Map(entityIds.map((id, index) => [id, index]));
    entities.sort((a, b) => order.get(a.id)! - order.get(b.id)!);

    const inBundle = (node: { id: string; type: string }) => order.has(node.id) || node.type === "self";
    const label = (node: { name: string; type: string }) => (node.type === "self" ? "User" : node.name);
    const relationships = edges
      .filter((edge) => inBundle(edge.source) && inBundle(edge.target))
      .slice(0, 25)
      .map((edge) => ({ source: label(edge.source), type: edge.type, target: label(edge.target), memory_ids: edge.memory_ids }));

    const memoryText = (memory: SearchHit) =>
      memory.content.length <= 500 ? memory.content : memory.summary ?? `${memory.content.slice(0, 500)}…`;

    // Fill the text budget: memories first (up to 70%, always at least one), then entities, then connections.
    const lines: string[] = [];
    let used = 0;
    const add = (line: string, cap: number, force = false) => {
      if (!force && used + line.length + 1 > cap) return false;
      lines.push(line);
      used += line.length + 1;
      return true;
    };
    const memories: Array<Record<string, unknown>> = [];
    if (found.results.length) add("Memories from the user's personal memory (most relevant first):", input.max_chars);
    for (const memory of found.results) {
      const date = isoDay(memory.occurred_at ?? memory.created_at);
      const meta = [memory.category, ...memory.tags.slice(0, 4)].filter(Boolean).join(", ");
      const line = `- [${date}] ${memory.title ? `${memory.title}: ` : ""}${memoryText(memory)}${meta ? ` (${meta})` : ""}`;
      if (!add(line, input.max_chars * 0.7, memories.length === 0)) break;
      memories.push({
        id: memory.id, title: memory.title, text: memoryText(memory), date, category: memory.category, tags: memory.tags,
        source: memory.source, relevance: memory.relevance, matched_by: memory.matched_by,
      });
    }
    const includedEntities: typeof entities = [];
    if (entities.length && add("People, places and things:", input.max_chars * 0.85)) {
      for (const entity of entities) {
        const aka = entity.aliases.length ? `, also "${entity.aliases.slice(0, 3).join('", "')}"` : "";
        if (!add(`- ${entity.name} (${entity.type}${aka})${entity.description ? `: ${entity.description}` : ""}`, input.max_chars * 0.85)) break;
        includedEntities.push(entity);
      }
    }
    const includedRelationships: typeof relationships = [];
    if (relationships.length && add("Connections:", input.max_chars)) {
      for (const edge of relationships) {
        if (!add(`- ${edge.source} ${edge.type.replace(/_/g, " ")} ${edge.target}`, input.max_chars)) break;
        includedRelationships.push(edge);
      }
    }

    return {
      query: input.query,
      generated_at: new Date().toISOString(),
      memory_count: memories.length,
      truncated: memories.length < found.results.length || includedEntities.length < entities.length || includedRelationships.length < relationships.length,
      memories,
      entities: includedEntities,
      relationships: includedRelationships,
      text: lines.join("\n"),
      warnings: found.warnings,
    };
  }

  return { search, context };
}

export type SearchService = ReturnType<typeof createSearchService>;
