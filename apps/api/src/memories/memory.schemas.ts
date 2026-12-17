import { z } from "zod";

const dateInput = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);
const tags = z.array(z.string().trim().min(1).max(40)).max(20);

export const createMemorySchema = z.object({
  content: z.string().trim().min(1).max(20_000),
  title: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  tags: tags.optional(),
  source: z.string().trim().min(1).max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  occurred_at: dateInput.optional(),
  /** Run AI extraction (entities, relationships, category, summary). The embedding is always computed when AI is configured. */
  extract: z.boolean().default(true),
  /** Wait for AI processing (about 5-10s) and return its report, or return 202 at once and process in the background. */
  wait: z.boolean().default(true),
});

export const updateMemorySchema = z.object({
  content: z.string().trim().min(1).max(20_000).optional(),
  title: z.string().trim().min(1).max(200).nullable().optional(),
  category: z.string().trim().min(1).max(60).nullable().optional(),
  tags: tags.optional(),
  source: z.string().trim().min(1).max(200).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  occurred_at: dateInput.nullable().optional(),
  extract: z.boolean().default(true),
  wait: z.boolean().default(true),
});

export const listMemoriesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  category: z.string().trim().min(1).optional(),
  tag: z.string().trim().min(1).optional(),
  status: z.enum(["pending", "complete", "failed", "skipped"]).optional(),
});

export const reprocessSchema = z.object({
  extract: z.boolean().default(true),
  wait: z.boolean().default(true),
}).default({ extract: true, wait: true });

export const idParams = z.object({ id: z.uuid() });

export type CreateMemoryInput = z.infer<typeof createMemorySchema>;
export type UpdateMemoryInput = z.infer<typeof updateMemorySchema>;
