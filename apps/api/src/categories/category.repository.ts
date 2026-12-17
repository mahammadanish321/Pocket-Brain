import { sql } from "../db";
import type { Db } from "../lib/db-types";
import { HttpError } from "../errors";
import { displayCategory, slugify } from "../lib/text";

export type Category = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  memory_count: number;
  created_at: Date;
  updated_at: Date;
};

export const categoryRepository = {
  list(userId: string) {
    return sql<Category[]>`
      SELECT c.id, c.name, c.slug, c.description, c.created_at, c.updated_at,
             count(m.id)::int AS memory_count
      FROM categories c
      LEFT JOIN memories m ON m.category_id = c.id AND m.deleted_at IS NULL
      WHERE c.user_id = ${userId}
      GROUP BY c.id
      ORDER BY memory_count DESC, c.name
    `;
  },

  async names(db: Db, userId: string, limit = 100) {
    const rows = await db<{ name: string }[]>`
      SELECT c.name FROM categories c
      LEFT JOIN memories m ON m.category_id = c.id AND m.deleted_at IS NULL
      WHERE c.user_id = ${userId}
      GROUP BY c.id ORDER BY count(m.id) DESC, c.name LIMIT ${limit}
    `;
    return rows.map((row) => row.name);
  },

  async findBySlug(db: Db, userId: string, name: string) {
    const [category] = await db<{ id: string; name: string }[]>`
      SELECT id, name FROM categories WHERE user_id = ${userId} AND slug = ${slugify(name)}
    `;
    return category;
  },

  /**
   * Returns the user's category with the same slug ("work", "Work ", "WORK" are one category),
   * creating it when it is new. `created` says which happened.
   */
  async resolve(db: Db, userId: string, name: string) {
    const slug = slugify(name);
    if (!slug) return null;
    const [category] = await db<{ id: string; name: string; created: boolean }[]>`
      INSERT INTO categories (user_id, name, slug)
      VALUES (${userId}, ${displayCategory(name)}, ${slug})
      ON CONFLICT (user_id, slug) DO UPDATE SET updated_at = categories.updated_at
      RETURNING id, name, (xmax = 0) AS created
    `;
    return category!;
  },

  async create(userId: string, input: { name: string; description?: string | null }) {
    const slug = slugify(input.name);
    if (!slug) throw new HttpError(400, "Category name must contain letters or numbers");
    const [category] = await sql<{ id: string }[]>`
      INSERT INTO categories (user_id, name, slug, description)
      VALUES (${userId}, ${displayCategory(input.name)}, ${slug}, ${input.description ?? null})
      ON CONFLICT (user_id, slug) DO NOTHING
      RETURNING id
    `;
    if (!category) throw new HttpError(409, "A category with this name already exists");
    return this.get(userId, category.id);
  },

  async get(userId: string, id: string) {
    const [category] = await sql<Category[]>`
      SELECT c.id, c.name, c.slug, c.description, c.created_at, c.updated_at,
             (SELECT count(*)::int FROM memories m WHERE m.category_id = c.id AND m.deleted_at IS NULL) AS memory_count
      FROM categories c WHERE c.id = ${id} AND c.user_id = ${userId}
    `;
    return category;
  },

  async update(userId: string, id: string, input: { name?: string; description?: string | null }) {
    const changes: Record<string, unknown> = {};
    if (input.name !== undefined) {
      const slug = slugify(input.name);
      if (!slug) throw new HttpError(400, "Category name must contain letters or numbers");
      changes.name = displayCategory(input.name);
      changes.slug = slug;
    }
    if (input.description !== undefined) changes.description = input.description;
    if (Object.keys(changes).length === 0) return this.get(userId, id);
    try {
      const [updated] = await sql<{ id: string }[]>`
        UPDATE categories SET ${sql(changes as never)}, updated_at = NOW()
        WHERE id = ${id} AND user_id = ${userId} RETURNING id
      `;
      return updated ? this.get(userId, id) : undefined;
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new HttpError(409, "A category with this name already exists");
      throw error;
    }
  },

  /** Memories in the category keep existing and become uncategorised. */
  async remove(userId: string, id: string) {
    const [deleted] = await sql<{ id: string }[]>`DELETE FROM categories WHERE id = ${id} AND user_id = ${userId} RETURNING id`;
    return Boolean(deleted);
  },
};
