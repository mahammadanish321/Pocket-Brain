import { z } from "zod";

/** Must match the vector(768) columns in the database. */
export const EMBEDDING_DIMENSIONS = 768;

export const ENTITY_TYPES = ["person", "place", "organization", "event", "project", "object", "concept", "other"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

const entitySchema = z.object({
  name: z.string().trim().min(1).max(120),
  type: z.enum(ENTITY_TYPES).catch("other"),
  description: z.string().trim().max(300).nullish().catch(null),
  aliases: z.array(z.string().trim().min(1).max(120)).max(10).nullish().catch(null),
  role: z.string().trim().max(60).nullish().catch(null),
});

const relationshipSchema = z.object({
  source: z.string().trim().min(1).max(120),
  target: z.string().trim().min(1).max(120),
  type: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).nullish().catch(null),
  confidence: z.number().min(0).max(1).nullish().catch(null),
});

/** Keeps the valid items of a list and drops the rest, so one bad item doesn't discard the whole extraction. */
function validItems<T extends z.ZodType>(item: T, max: number) {
  return z
    .array(z.unknown())
    .catch([])
    .transform((items) => items.flatMap((value) => {
      const parsed = item.safeParse(value);
      return parsed.success ? [parsed.data as z.infer<T>] : [];
    }).slice(0, max));
}

/**
 * What the model proposes. The pipeline treats it as a proposal: it is validated
 * here, then matching, IDs and writes are done by deterministic application code.
 */
export const extractionSchema = z.object({
  title: z.string().trim().min(1).max(200).nullish().catch(null),
  summary: z.string().trim().min(1).max(1000).nullish().catch(null),
  category: z.string().trim().min(1).max(60).nullish().catch(null),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).nullish().catch(null),
  occurred_at: z.string().trim().nullish().catch(null),
  entities: validItems(entitySchema, 30),
  relationships: validItems(relationshipSchema, 40),
});

export type Extraction = z.infer<typeof extractionSchema>;
export type ExtractedEntity = Extraction["entities"][number];
export type ExtractedRelationship = Extraction["relationships"][number];

export interface ExtractionContext {
  now: Date;
  /** The user's existing category names, so the model reuses them instead of inventing near-duplicates. */
  categories: string[];
  /** Frequently mentioned entities, so the model reuses their canonical names. */
  knownEntities: Array<{ name: string; type: string }>;
}

export interface AiProvider {
  readonly name: string;
  readonly embeddingModel: string;
  extract(text: string, context: ExtractionContext): Promise<Extraction>;
  /** Unit-length vectors of EMBEDDING_DIMENSIONS, one per input text, in order. */
  embed(texts: string[], purpose: "document" | "query"): Promise<number[][]>;
}

export class AiProviderError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "AiProviderError";
  }
}

export function normalizeVector(values: number[]) {
  const length = Math.hypot(...values);
  return length > 0 ? values.map((value) => value / length) : values;
}
