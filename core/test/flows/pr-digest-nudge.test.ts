import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { withDb } from "../harness.ts";

// The stale PR nudge folded into the PR digest: an install that ran the nudge gets the digest with the nudge's settings where
// it has none of its own; any other install is left as it was.
const MIGRATION = readFileSync(new URL("../fixtures/squashed-migrations/202612121700_pr_digest_takes_the_nudge.sql", import.meta.url), "utf8");

test("an install that ran the nudge gets the digest and the nudge's settings the digest lacks; others are untouched", async () => {
  const db = await withDb();
  try {
    const q = (sql: string, values: unknown[] = []) => db.owner.pool.query(sql, values);
    const [ran, both, never] = [randomUUID(), randomUUID(), randomUUID()];
    for (const ws of [ran, both, never]) await q("insert into core.workspaces (id) values ($1)", [ws]);
    const mod = (ws: string, name: string, on: boolean) => q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, $2, 'official', 'd', 'loaded', $3)", [ws, name, on]);
    const set = (ws: string, key: string, value: unknown) => q("insert into core.settings (workspace_id, key, value) values ($1, $2, $3)", [ws, key, JSON.stringify(value)]);
    // Ran only the nudge, with its own repositories and idle days.
    await mod(ran, "stale-pr-nudge", true);
    await mod(ran, "pr-digest", false);
    await set(ran, "stale_pr_nudge_repos", ["acme/api"]);
    await set(ran, "stale_pr_nudge_days", 4);
    // Ran both: the digest's own repositories stand, and the nudge's default idle days (2) carry.
    await mod(both, "stale-pr-nudge", true);
    await mod(both, "pr-digest", true);
    await set(both, "stale_pr_nudge_repos", ["acme/api"]);
    await set(both, "pr_digest_repos", ["acme/web"]);
    // Never ran the nudge (its settings left from an earlier try).
    await mod(never, "stale-pr-nudge", false);
    await mod(never, "pr-digest", false);
    await set(never, "stale_pr_nudge_repos", ["acme/api"]);

    await q(MIGRATION);
    await q(MIGRATION);
    const on = async (ws: string) => (await q("select enabled from core.modules where workspace_id = $1 and name = 'pr-digest'", [ws])).rows[0]?.enabled;
    const settings = async (ws: string) => Object.fromEntries((await q("select key, value from core.settings where workspace_id = $1 and key like 'pr_digest_%'", [ws])).rows.map((r) => [r.key, r.value]));
    expect(await on(ran)).toBe(true);
    expect(await settings(ran)).toEqual({ pr_digest_repos: ["acme/api"], pr_digest_stale_days: 4 });
    expect(await on(both)).toBe(true);
    expect(await settings(both)).toEqual({ pr_digest_repos: ["acme/web"], pr_digest_stale_days: 2 });
    expect(await on(never)).toBe(false);
    expect((await q("select count(*)::int as n from core.modules where name = 'stale-pr-nudge' and enabled")).rows[0].n).toBe(0);
    expect(await settings(never)).toEqual({});
  } finally {
    await db.drop();
  }
}, 60_000);
