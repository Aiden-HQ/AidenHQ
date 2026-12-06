// The Board's typed contract: a Zod schema per route input and output. Later Board PRs add the rest of the routes' shapes.
import { z } from "zod";

export const SearchHit = z.object({ id: z.string(), identifier: z.string(), title: z.string(), status: z.string() });
export const SearchResult = z.object({ rows: z.array(SearchHit), semantic: z.boolean() });
