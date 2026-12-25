import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { withDb } from "../harness.ts";

// Code review's `codex-native` engine became `codex`: a saved setting keeps its combos under the new name.
const MIGRATION = readFileSync(new URL("../../migrations/202612121244_code_review_codex_engine.sql", import.meta.url), "utf8");

test("a saved code review setting naming codex-native names codex after the migration; nothing else changes, and its revision moves on", async () => {
  const db = await withDb();
  try {
    const q = (sql: string, values: unknown[] = []) => db.owner.pool.query(sql, values);
    const ws = randomUUID();
    await q("insert into core.workspaces (id) values ($1)", [ws]);
    const combo = { engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "medium", mandatory: true };
    const saved = { repos: [{ repo: "acme/api", ignore: ["codex-native"], by_tier: { standard: { on_open: [combo], on_push: [{ ...combo, engine: "claude-code" }] } } }] };
    await q("insert into core.settings (workspace_id, key, value) values ($1, 'code_review', $2)", [ws, JSON.stringify(saved)]);
    await q("insert into core.subject_revs (workspace_id, subject_key, rev) values ($1, 'setting:code_review', 3)", [ws]);
    await q(MIGRATION);
    await q(MIGRATION);
    // The revision moved once: the second run found nothing to rename.
    expect((await q("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:code_review'", [ws])).rows[0].rev).toBe(4);
    const [row] = (await q("select value from core.settings where workspace_id = $1 and key = 'code_review'", [ws])).rows;
    expect(row.value).toEqual({ repos: [{ repo: "acme/api", ignore: ["codex-native"], by_tier: { standard: { on_open: [{ ...combo, engine: "codex" }], on_push: [{ ...combo, engine: "claude-code" }] } } }] });
  } finally {
    await db.drop();
  }
}, 60_000);
