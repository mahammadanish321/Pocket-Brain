import type { Sql, TransactionSql } from "postgres";

/** A connection pool or an open transaction: anything that can run a tagged query. */
export type Db = Sql | TransactionSql;

/** pgvector literal: '[0.1,0.2,...]'. Pass it as a parameter and cast with ::vector. */
export function toVectorLiteral(values: number[]) {
  return `[${values.join(",")}]`;
}
