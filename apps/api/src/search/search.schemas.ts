import { z } from "zod";

const dateInput = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);

const filters = {
  /** Only memories that happened (or, without a date, were saved) on or after this date. */
  from: dateInput.optional(),
  /** ...and on or before this date. A plain date includes that whole day. */
  to: dateInput.optional(),
  category: z.string().trim().min(1).max(60).optional(),
  /** Memories with any of these tags. */
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  /** Memories that mention any of these entities. */
  entity_ids: z.array(z.uuid()).max(20).optional(),
};

export const searchSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(100).default(10),
  mode: z.enum(["hybrid", "keyword", "semantic"]).default("hybrid"),
  ...filters,
});

export const contextSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(20).default(8),
  /** Upper bound on the size of the prompt-ready `text` field. */
  max_chars: z.number().int().min(500).max(20_000).default(6000),
  ...filters,
});

export const graphQuery = z.object({ depth: z.coerce.number().int().min(1).max(3).default(2) });

export type SearchInput = z.infer<typeof searchSchema>;
export type ContextInput = z.infer<typeof contextSchema>;
