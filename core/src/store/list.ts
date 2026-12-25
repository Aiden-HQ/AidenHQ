import type { z } from "zod";
import type { RowsQuery } from "./source-probe.ts";

// A bounded read: a fleet list holds at most LIMIT rows, oldest first unless the list says otherwise, and says when it was cut (`more`).

/** The most rows a fleet list holds. */
export const LIMIT = 20;
export type List<T> = { items: T[]; more: boolean };
export const cut = <T>(all: T[]): List<T> => ({ items: all.slice(0, LIMIT), more: all.length > LIMIT });

/** `sql`'s rows, at most LIMIT, each parsed by `schema`. */
export async function list<T>(tx: RowsQuery, schema: z.ZodType<T>, sql: string, params: unknown[]): Promise<List<T>> {
  const { rows } = await tx.query(`${sql} limit ${LIMIT + 1}`, params);
  const { items, more } = cut(rows);
  return { items: items.map((r) => schema.parse(r)), more };
}
