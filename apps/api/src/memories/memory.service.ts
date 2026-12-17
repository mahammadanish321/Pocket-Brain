import type { FastifyBaseLogger } from "fastify";
import { sql } from "../db";
import type { AiProvider, Extraction } from "../ai";
import { categoryRepository } from "../categories/category.repository";
import { entityRepository } from "../entities/entity.repository";
import { relationshipRepository } from "../relationships/relationship.repository";
import { HttpError } from "../errors";
import type { Db } from "../lib/db-types";
import {
  contentHash, mergeTags, normalizeName, normalizeRelationshipType, parseDate, SELF_NAMES,
} from "../lib/text";
import { memoryRepository, type EditableMemoryFields, type Memory } from "./memory.repository";
import type { CreateMemoryInput, UpdateMemoryInput } from "./memory.schemas";

/** Who is acting: the user, and the API key used (null for a logged-in session). Recorded as provenance. */
export type Actor = { userId: string; apiKeyId: string | null };

/** Two memories this similar (cosine) are flagged as possible duplicates. Flagged only, never merged automatically. */
export const NEAR_DUPLICATE_SIMILARITY = 0.9;

export type ProcessingReport = {
  status: "complete" | "failed" | "skipped" | "superseded";
  errors: string[];
  category: { id: string; name: string; created: boolean } | null;
  entities: Array<{ id: string; name: string; type: string; role: string | null; created: boolean; mentioned_as?: string }>;
  relationships: Array<{ source: string; type: string; target: string }>;
  possible_duplicates: Array<{ id: string; title: string | null; content: string; similarity: number }>;
  extraction: Extraction | null;
};

export type DetailedMemory = Memory & { entities: Array<{ id: string; type: string; name: string; role: string | null }> };

export function createMemoryService(ai: AiProvider | null, log: FastifyBaseLogger) {
  async function detailed(db: Db, userId: string, id: string): Promise<DetailedMemory | undefined> {
    const memory = await memoryRepository.get(db, userId, id);
    if (!memory) return undefined;
    const entities = await entityRepository.forMemory(db, [id]);
    return { ...memory, entities: entities.map(({ memory_id: _memoryId, ...entity }) => entity) };
  }

  /**
   * Turns an extraction into graph data for one memory: matches each entity to an existing one or creates it,
   * links it to the memory, and records relationships with this memory as their evidence.
   */
  async function applyGraph(tx: Db, actor: Actor, memoryId: string, extraction: Extraction) {
    const ids = new Map<string, string>();
    const names = new Map<string, string>();
    let selfId: string | null = null;
    const self = async () => (selfId ??= await entityRepository.ensureSelf(tx, actor.userId));
    const entities: ProcessingReport["entities"] = [];

    for (const entity of extraction.entities) {
      const normalized = normalizeName(entity.name);
      if (!normalized) continue;
      if (SELF_NAMES.has(normalized)) {
        ids.set(normalized, await self());
        continue;
      }
      if (ids.has(normalized)) continue;
      const aliases = [...new Set((entity.aliases ?? []).map(normalizeName))]
        .filter((alias) => alias && alias !== normalized && !SELF_NAMES.has(alias));

      const match = await entityRepository.findMatch(tx, actor.userId, entity.type, normalized, aliases);
      let id: string;
      let created = false;
      let name = entity.name.trim();
      let type: string = entity.type;
      if (match) {
        ({ id, name, type } = match);
        await entityRepository.enrich(tx, id, [normalized, ...aliases], entity.description ?? null);
      } else {
        ({ id, created } = await entityRepository.insert(tx, actor.userId, {
          type, name, normalizedName: normalized, aliases, description: entity.description ?? null,
        }));
      }
      for (const key of [normalized, ...aliases]) if (!ids.has(key)) ids.set(key, id);
      names.set(id, name);
      await entityRepository.linkMemory(tx, { memoryId, entityId: id, userId: actor.userId, role: entity.role ?? null });
      if (entities.some((reported) => reported.id === id)) continue;
      const mentionedAs = entity.name.trim() !== name ? { mentioned_as: entity.name.trim() } : {};
      entities.push({ id, name, type, role: entity.role ?? null, created, ...mentionedAs });
    }

    const resolve = async (name: string) => {
      const normalized = normalizeName(name);
      if (SELF_NAMES.has(normalized)) return self();
      return ids.get(normalized) ?? null;
    };
    const relationships: ProcessingReport["relationships"] = [];
    for (const edge of extraction.relationships) {
      const [sourceId, targetId] = [await resolve(edge.source), await resolve(edge.target)];
      const type = normalizeRelationshipType(edge.type);
      if (!sourceId || !targetId || sourceId === targetId || !type) continue;
      await relationshipRepository.upsert(tx, actor.userId, {
        sourceId, targetId, type, description: edge.description ?? null, confidence: edge.confidence ?? null, memoryId,
      });
      const label = (id: string) => (id === selfId ? "me" : names.get(id) ?? id);
      relationships.push({ source: label(sourceId), type, target: label(targetId) });
    }

    if (selfId) await entityRepository.linkMemory(tx, { memoryId, entityId: selfId, userId: actor.userId, role: "author" });
    return { entities, relationships };
  }

  /**
   * The Phase 2 pipeline for one memory: embed + extract (AI proposes), then deterministic code
   * classifies, matches entities, maps relationships, flags near-duplicates and stores the result.
   * Safe to re-run: the memory's graph links are rebuilt from scratch each time.
   */
  async function processMemory(actor: Actor, memoryId: string, options: { extract: boolean }): Promise<ProcessingReport | null> {
    const memory = await memoryRepository.get(sql, actor.userId, memoryId);
    if (!memory) return null;
    const report: ProcessingReport = {
      status: "complete", errors: [], category: null, entities: [], relationships: [], possible_duplicates: [], extraction: null,
    };

    if (!ai) {
      await memoryRepository.applyProcessing(sql, memoryId, {
        status: "skipped", error: "No AI provider configured", embedding: null, embeddingModel: null,
        summary: undefined, title: null, categoryId: null, occurredAt: null, addTags: [],
      });
      return { ...report, status: "skipped", errors: ["No AI provider configured"] };
    }

    const embedText = memory.title ? `${memory.title}\n\n${memory.content}` : memory.content;
    const [embedded, extracted] = await Promise.allSettled([
      ai.embed([embedText], "document").then(([vector]) => vector!),
      options.extract
        ? (async () => ai.extract(memory.content, {
          now: new Date(),
          categories: await categoryRepository.names(sql, actor.userId),
          knownEntities: await entityRepository.known(sql, actor.userId),
        }))()
        : Promise.resolve(null),
    ]);
    const embedding = embedded.status === "fulfilled" ? embedded.value : null;
    const extraction = extracted.status === "fulfilled" ? extracted.value : null;
    if (embedded.status === "rejected") report.errors.push(`embedding: ${(embedded.reason as Error).message}`);
    if (extracted.status === "rejected") report.errors.push(`extraction: ${(extracted.reason as Error).message}`);
    report.extraction = extraction;

    if (embedding) {
      report.possible_duplicates = await memoryRepository.findSimilar(sql, actor.userId, embedding, {
        limit: 3, minSimilarity: NEAR_DUPLICATE_SIMILARITY, excludeId: memoryId,
      });
    }

    return sql.begin(async (tx) => {
      const current = await memoryRepository.get(tx, actor.userId, memoryId, { forUpdate: true });
      // Deleted, or edited while the AI was running: that edit triggers its own processing.
      if (!current || current.content_hash !== memory.content_hash) return { ...report, status: "superseded" as const };

      let categoryId: string | null = null;
      if (current.category_id) {
        report.category = { id: current.category_id, name: current.category!, created: false };
      } else if (extraction?.category) {
        const category = await categoryRepository.resolve(tx, actor.userId, extraction.category);
        if (category) {
          categoryId = category.id;
          report.category = category;
        }
      }

      // Rebuild the graph only from a successful extraction; if extraction failed, the old graph is kept.
      if (extraction || !options.extract) {
        await entityRepository.unlinkMemory(tx, memoryId);
        await relationshipRepository.detachMemory(tx, actor.userId, memoryId);
      }
      if (extraction) Object.assign(report, await applyGraph(tx, actor, memoryId, extraction));

      report.status = report.errors.length ? "failed" : "complete";
      await memoryRepository.applyProcessing(tx, memoryId, {
        status: report.status,
        error: report.errors.join("; ") || null,
        embedding,
        embeddingModel: ai.embeddingModel,
        summary: extraction ? extraction.summary ?? null : options.extract ? undefined : null,
        title: extraction?.title ?? null,
        categoryId,
        occurredAt: parseDate(extraction?.occurred_at),
        addTags: mergeTags(extraction?.tags),
      });
      return report;
    });
  }

  /** Runs processing now, or in the background when the client doesn't want to wait for the AI. */
  async function runProcessing(actor: Actor, memoryId: string, options: { extract: boolean; wait: boolean }) {
    if (options.wait) return processMemory(actor, memoryId, options);
    processMemory(actor, memoryId, options).catch(async (error: Error) => {
      log.error({ err: error, memoryId }, "background memory processing failed");
      await memoryRepository.markFailed(sql, memoryId, error.message).catch(() => {});
    });
    return null;
  }

  return {
    get: (actor: Actor, id: string) => detailed(sql, actor.userId, id),

    async list(actor: Actor, filters: { limit: number; offset: number; category?: string; tag?: string; status?: Memory["processing_status"] }) {
      let categoryId: string | undefined;
      if (filters.category) {
        const category = await categoryRepository.findBySlug(sql, actor.userId, filters.category);
        if (!category) return [];
        categoryId = category.id;
      }
      return memoryRepository.list(actor.userId, { ...filters, categoryId });
    },

    async create(actor: Actor, input: CreateMemoryInput) {
      const content = input.content.trim();
      const hash = contentHash(content);
      const duplicate = await memoryRepository.findByHash(sql, actor.userId, hash);
      if (duplicate) return { status: "duplicate" as const, memory: (await detailed(sql, actor.userId, duplicate.id))!, processing: null };

      const id = await sql.begin(async (tx) => {
        const category = input.category ? await categoryRepository.resolve(tx, actor.userId, input.category) : null;
        const metadata = input.metadata ?? {};
        const memoryId = await memoryRepository.insert(tx, {
          userId: actor.userId, title: input.title ?? null, content, contentHash: hash, categoryId: category?.id ?? null,
          tags: mergeTags(input.tags), source: input.source ?? null, metadata, occurredAt: parseDate(input.occurred_at), apiKeyId: actor.apiKeyId,
        });
        await memoryRepository.addHistory(tx, {
          memoryId, userId: actor.userId, version: 1, changeType: "created", previousContent: null, content,
          source: input.source ?? null, metadata, apiKeyId: actor.apiKeyId, snapshot: null,
        });
        return memoryId;
      });

      const processing = await runProcessing(actor, id, { extract: input.extract, wait: input.wait });
      return { status: input.wait ? ("created" as const) : ("accepted" as const), memory: (await detailed(sql, actor.userId, id))!, processing };
    },

    /** Client edits bump the version and are recorded in history. A content change re-runs the pipeline. */
    async update(actor: Actor, id: string, input: UpdateMemoryInput) {
      const result = await sql.begin(async (tx) => {
        const current = await memoryRepository.get(tx, actor.userId, id, { forUpdate: true });
        if (!current) return null;
        const fields: EditableMemoryFields = {};
        let contentChanged = false;

        if (input.content !== undefined && input.content.trim() !== current.content) {
          const content = input.content.trim();
          const hash = contentHash(content);
          const duplicate = await memoryRepository.findByHash(tx, actor.userId, hash, id);
          if (duplicate) throw new HttpError(409, "Another memory already has this content", { duplicate_of: duplicate.id });
          Object.assign(fields, { content, content_hash: hash, processing_status: "pending" });
          contentChanged = true;
        }
        if (input.title !== undefined) fields.title = input.title;
        if (input.category !== undefined) {
          fields.category_id = input.category === null ? null : (await categoryRepository.resolve(tx, actor.userId, input.category))?.id ?? null;
        }
        if (input.tags !== undefined) fields.tags = mergeTags(input.tags);
        if (input.source !== undefined) fields.source = input.source;
        if (input.metadata !== undefined) fields.metadata = input.metadata;
        if (input.occurred_at !== undefined) fields.occurred_at = parseDate(input.occurred_at);
        if (Object.keys(fields).length === 0) return { contentChanged: false };

        await memoryRepository.update(tx, actor.userId, id, fields);
        await memoryRepository.addHistory(tx, {
          memoryId: id, userId: actor.userId, version: current.version + 1, changeType: "updated",
          previousContent: current.content, content: fields.content ?? current.content,
          source: fields.source !== undefined ? fields.source : current.source,
          metadata: fields.metadata ?? current.metadata, apiKeyId: actor.apiKeyId, snapshot: current,
        });
        return { contentChanged };
      });
      if (!result) return null;
      const processing = result.contentChanged
        ? await runProcessing(actor, id, { extract: input.extract, wait: input.wait })
        : null;
      return { memory: (await detailed(sql, actor.userId, id))!, processing };
    },

    async remove(actor: Actor, id: string) {
      return sql.begin(async (tx) => {
        const current = await memoryRepository.get(tx, actor.userId, id, { forUpdate: true });
        if (!current) return false;
        const deleted = await memoryRepository.softDelete(tx, actor.userId, id);
        await memoryRepository.addHistory(tx, {
          memoryId: id, userId: actor.userId, version: deleted!.version, changeType: "deleted",
          previousContent: current.content, content: current.content, source: current.source,
          metadata: current.metadata, apiKeyId: actor.apiKeyId, snapshot: current,
        });
        return true;
      });
    },

    async reprocess(actor: Actor, id: string, options: { extract: boolean; wait: boolean }) {
      const memory = await memoryRepository.get(sql, actor.userId, id);
      if (!memory) return null;
      const processing = await runProcessing(actor, id, options);
      return { memory: (await detailed(sql, actor.userId, id))!, processing };
    },

    history: (actor: Actor, id: string) => memoryRepository.history(actor.userId, id),
  };
}

export type MemoryService = ReturnType<typeof createMemoryService>;
