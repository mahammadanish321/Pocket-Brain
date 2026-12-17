import { readdir } from "node:fs/promises";
import path from "node:path";
import { sql } from "./db";
import type { Sql } from "postgres";

const migrationsDir = path.resolve(import.meta.dir, "../../../packages/database/migrations");

/** Applies every packages/database/migrations/*.sql file not yet recorded in schema_migrations, in name order. */
export async function migrate(db: Sql = sql, log: (message: string) => void = console.log) {
  await db`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
  const applied = new Set((await db<{ name: string }[]>`SELECT name FROM schema_migrations`).map((row) => row.name));
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith(".sql")).sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const text = await Bun.file(path.join(migrationsDir, file)).text();
    await db.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
    });
    log(`applied ${file}`);
  }
}

if (import.meta.main) {
  await migrate();
  await sql.end();
}
