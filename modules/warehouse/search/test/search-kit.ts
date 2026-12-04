// Shared by the search tests: a PGlite with pgvector behind a search over a fake control plane.
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { createSearch, type Issue, type Models } from "../src/search.ts";

export async function setup({ issues, failEmbed = () => false, listFails = () => false, hang = () => false, facts = async () => ({ facts: [], tail: 0 }), summarize, slowEmbed, reconcileTimeoutMs, embeddings = { on: true }, record }: { record?: (p: { rows: number; error: string | null }) => Promise<void>; embeddings?: { on: boolean }; issues: Map<string, Issue>; failEmbed?: (texts: string[]) => boolean; listFails?: (offset: number) => boolean; hang?: () => boolean; reconcileTimeoutMs?: number; facts?: Parameters<typeof createSearch>[0]["facts"]; summarize?: () => Models["summarize"]; slowEmbed?: () => Promise<void> }) {
  const pg = new PGlite({ extensions: { vector } });
  await pg.exec("CREATE EXTENSION vector; CREATE SCHEMA src_meta; CREATE SEQUENCE src_meta.seq; CREATE SCHEMA src_tasks;");
  const db = new DatabaseSync(":memory:");
  let t = Date.parse("2026-11-23T10:00:00Z");
  const embeds: string[][] = [];
  // Meaning, faked: one axis per topic, so "critique" is near a code-review task without sharing a word with it.
  const axis = (s: string) => [/review|critique/i.test(s) ? 1 : 0, /kernel|scheduler/i.test(s) ? 1 : 0, 0.05];
  const models: Models = {
    model: "acme/embed-1", threshold: 0.8,
    embed: async (texts) => { embeds.push(texts); await slowEmbed?.(); if (failEmbed(texts)) throw new Error("upstream down"); return texts.map(axis); },
  };
  const search = createSearch({
    db, facts, sql: () => pg as never, migrate: (ddl) => pg.exec(ddl).then(() => undefined), embeddings: () => embeddings.on, record, models: () => ({ ...models, ...(summarize?.() ? { summarize: summarize() } : {}) }), now: () => t, reconcileTimeoutMs,
    cp: {
      company: async () => "co-1",
      issue: async (id) => issues.get(id) ?? null,
      comments: async () => [],
      list: async (_c, offset, limit) => { if (hang()) return new Promise<Issue[]>(() => {}); if (listFails(offset)) throw new Error("control plane 502"); return [...issues.values()].slice(offset, offset + limit); },
    },
    local: async () => ({ prs: [], paths: [], final: "" }), agentName: async () => null, projectName: async () => null,
  });
  const drain = async () => { t += 60_000; while (await search.tick()) t += 60_000; };
  return { pg, db, search, embeds, drain, advance: (ms: number) => (t += ms), now: () => t };
}

export const issue = (id: string, title: string, over: Partial<Issue> = {}): Issue => ({ id, companyId: "co-1", identifier: `WOR-${id.slice(-2)}`, title, description: "", status: "todo", updatedAt: "2026-11-23T09:00:00Z", ...over });
