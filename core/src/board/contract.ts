// The Board's one typed contract: a Zod schema per route input and output, plus the row types the web renders. The web
// imports this file only, type-only (dependency-cruiser `web-contract-only`). Names follow the web's own types, so the
// port keeps component props. Ids are strings on the wire.
import { z } from "zod";

export { RefusalBody } from "./route.ts";

// --- Session and sign-in (Task 6) ---

// --- Tasks: fields, search (Task 5) and the board (Task 7) ---

export const Bucket = z.enum(["triage", "today", "tomorrow", "later", "backlog"]);
export const Priority = z.enum(["none", "low", "medium", "high", "urgent"]);
export const SearchHit = z.object({ id: z.string(), identifier: z.string(), title: z.string(), status: z.string() });
export const SearchResult = z.object({ rows: z.array(SearchHit), semantic: z.boolean() });

// --- Home (Task 7) ---

// --- Agents, decisions, costs, flow, trace (Task 7) ---

// --- Settings (Task 7) ---

// --- Modules and the Library (Task 7) ---

// --- Connections (Task 9) ---

// --- Module pages (Task 10) ---

export const Ok = z.object({ ok: z.literal(true) });
