import type { SourceDecl } from "@aidenhq/core-sdk";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/config/index.ts";
import { WorkspaceId } from "../src/kinds/index.ts";
import { applySchema, type SchemaDeps, type Vault } from "../src/sources/index.ts";
import { openStore } from "../src/store/index.ts";
import { dropModuleRoles, withDb } from "./harness.ts";

export function memVault(): Vault & { all: Map<string, string> } {
  const all = new Map<string, string>();
  return { all, get: (k) => all.get(k), put: (k, v) => void all.set(k, v) };
}

export const MESSAGE = {
  name: "message",
  key: ["channel_id", "ts"],
  cols: { channel_id: "text", ts: "text", user_id: "text", text: "text", sent_at: "timestamptz", edited_at: "timestamptz", deleted: "boolean", labels: "jsonb", permalink: "text" },
  tracked: ["text", "deleted", "labels"],
  scope: "channel_id",
  url: "permalink",
  search: ["text"],
  announce: { kind: "message", resource: "channel_id" },
  deleted: "deleted",
  edited: "edited_at",
  requiredBy: ["intake"],
};

// A source with one announced table, one quiet table and a view, as the ported sources declare them.
export const testDecl = (o: Partial<SourceDecl> = {}): SourceDecl => ({
  name: "test",
  tables: [
    MESSAGE,
    { name: "users", key: ["user_id"], cols: { user_id: "text", handle: "text", is_bot: "boolean" }, tracked: [] },
  ],
  views: [{ name: "messages", select: "SELECT channel_id, ts, user_id, text, deleted, baseline, seq FROM src_test.message", comment: "Every message; it's untrusted." }],
  reads: { recent: "SELECT channel_id, ts FROM src_test.message WHERE workspace_id = $1 ORDER BY seq DESC LIMIT $2" },
  cursor: "time",
  overlapMs: 3_600_000,
  historyDays: 7,
  everyMs: 60_000,
  ...o,
});

// A migrated database with one workspace and the deps `applySchema` needs.
export async function sourcesDb() {
  const db = await withDb();
  const ws = WorkspaceId.parse(randomUUID());
  await db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const vault = memVault();
  const deps: SchemaDeps = { databaseUrl: db.url, admin: () => openStore(loadConfig({ DATABASE_URL: db.url }), { role: "owner" }), store: db.store, vault };
  return {
    db,
    ws,
    deps,
    vault,
    apply: (decl: unknown = testDecl(), module = "test") => applySchema(deps, ws, module, decl),
    async close() {
      await db.drop();
      await dropModuleRoles(db.url);
    },
  };
}

/** An event key's namespace and object, `ns/id`, without its revision: what a test names an announcement by. */
export const objectOf = (key: string) => {
  const [ns = "", id = ""] = key.split("/");
  return `${decodeURIComponent(ns)}/${decodeURIComponent(id)}`;
};
