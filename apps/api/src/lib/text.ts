import crypto from "node:crypto";

/** Words the extractor uses for the user themself. They resolve to the single 'self' entity. */
export const SELF_NAMES = new Set(["me", "i", "myself", "user", "the user", "self"]);

/** Canonical form for matching entity names and aliases: "  The  Hackathon! " -> "hackathon". */
export function normalizeName(name: string) {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_]+/g, " ")
    .replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "")
    .replace(/^the /, "")
    .trim();
}

/** URL-safe key for categories. Keeps non-Latin letters so "শিক্ষা" stays distinct from "Education". */
export function slugify(name: string) {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

/** Display form for a category name: trimmed, single spaces, first letter capitalised. */
export function displayCategory(name: string) {
  const clean = name.normalize("NFKC").replace(/\s+/g, " ").trim();
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function normalizeTag(tag: string) {
  return tag.normalize("NFKC").toLowerCase().trim().replace(/^#/, "").replace(/\s+/g, "-");
}

export function mergeTags(...lists: Array<readonly string[] | null | undefined>) {
  const tags = new Set<string>();
  for (const list of lists) for (const tag of list ?? []) {
    const normalized = normalizeTag(tag);
    if (normalized) tags.add(normalized);
  }
  return [...tags].slice(0, 20);
}

/** Relationship types are snake_case verb phrases: "Works At" -> "works_at". */
export function normalizeRelationshipType(type: string) {
  return type
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
}

/** Must match the SQL backfill in 002_intelligent_memory.sql. */
export function contentHash(content: string) {
  const normalized = content.trim().replace(/\s+/g, " ").toLowerCase();
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** Accepts ISO dates/datetimes from the model or the client; anything unparseable becomes null. */
export function parseDate(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < 1900 || year > 2200) return null;
  return date;
}

/** Lowercase words only, so entity names can be found inside a question. */
export function normalizeQuery(query: string) {
  return query.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}
