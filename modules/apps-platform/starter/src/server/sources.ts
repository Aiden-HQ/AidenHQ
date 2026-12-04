// Read the warehouse sources the app declares (`sources: [github]` in its registry entry), on the same pool as its own tables.
// The app's login can SELECT the curated views agents read in each declared source (its columns are in the source's module README
// or `source_sample`) and nothing else: a source it didn't declare answers "permission denied for schema src_<name>". Names are
// always qualified, so an app table with the same name as a view never shadows it, whatever search_path says.
import { query, Sql, sql } from "./db.ts"

const SOURCE = /^[a-z][a-z0-9_]{0,30}$/
const VIEW = /^[a-z][a-z0-9_]{0,62}$/

/** `"src_github"."issues"` for `view("github", "issues")`: use it inside a `sql` template. */
export function view(source: string, name: string): Sql {
  if (!SOURCE.test(source) || !VIEW.test(name)) throw new Error(`not a source or view name: ${source}.${name}`)
  return new Sql([`"src_${source}"."${name}"`])
}

/** Up to `limit` rows of a view; for an order or a filter write the query with `sql` and `view`. */
export function readView<T = Record<string, unknown>>(source: string, name: string, limit = 1000): Promise<T[]> {
  return query<T>(sql`SELECT * FROM ${view(source, name)} LIMIT ${Math.min(Math.max(1, Math.trunc(limit) || 1000), 10_000)}`)
}
