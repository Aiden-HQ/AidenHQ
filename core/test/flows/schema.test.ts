import { expect, test } from "bun:test";
import { loadConfig } from "../../src/config/index.ts";
import { openStore } from "../../src/store/index.ts";
import { withDb } from "../harness.ts";

test("every tenant table carries workspace_id", async () => {
  const db = await withDb();
  try {
    const { rows } = await db.owner.tx((tx) =>
      tx.query<{ t: string; nullable: string | null }>(`
        select t.table_schema || '.' || t.table_name as t, c.is_nullable as nullable
        from information_schema.tables t
        left join information_schema.columns c
          on c.table_schema = t.table_schema and c.table_name = t.table_name and c.column_name = 'workspace_id'
        where t.table_schema in ('core', 'events') and t.table_type = 'BASE TABLE' and t.table_name <> 'workspaces'`),
    );
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter((r) => r.nullable !== "NO").map((r) => r.t)).toEqual([]);
  } finally {
    await db.drop();
  }
});

test("kernel queries run as the non-bypass role", async () => {
  const db = await withDb();
  try {
    const app = await db.store.tx((tx) =>
      tx.query("select current_user as u, (select rolbypassrls from pg_roles where rolname = current_user) as bypass"),
    );
    expect(app.rows[0]).toEqual({ u: "aidenhq_app", bypass: false });
    const owner = await db.owner.tx((tx) => tx.query("select current_user as u"));
    expect(owner.rows[0].u).not.toBe("aidenhq_app");
    // A URL that carries its own startup options keeps them and still gets the role.
    const url = new URL(db.url);
    url.searchParams.set("options", "-c statement_timeout=5000");
    const withOptions = openStore(loadConfig({ DATABASE_URL: url.toString() }));
    try {
      const r = await withOptions.tx((tx) => tx.query("select current_user as u, current_setting('statement_timeout') as t"));
      expect(r.rows[0]).toEqual({ u: "aidenhq_app", t: "5s" });
    } finally {
      await withOptions.close();
    }
  } finally {
    await db.drop();
  }
});

test("listener survives a dropped connection", async () => {
  const db = await withDb();
  try {
    let reconnected = 0;
    let onReconnect = () => {};
    const got: string[] = [];
    let onNotify = () => {};
    await db.store.listen("events", {
      notify: (p) => { got.push(p); onNotify(); },
      reconnected: () => { reconnected++; onReconnect(); },
    });
    const poolSize = db.store.pool.totalCount;
    const back = new Promise<void>((r) => (onReconnect = r));
    await db.owner.tx((tx) => tx.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and query ilike 'listen%'"));
    await back;
    expect(reconnected).toBe(1);
    const heard = new Promise<void>((r) => (onNotify = r));
    await db.owner.tx((tx) => tx.query("select pg_notify('events', 'after')"));
    await heard;
    expect(got).toEqual(["after"]);
    expect(db.store.pool.totalCount).toBe(poolSize);
  } finally {
    await db.drop();
  }
});

test("task status and waiting_on agree", async () => {
  const db = await withDb();
  try {
    const insert = db.store.tx(async (tx) => {
      const ws = (await tx.query("insert into core.workspaces (id) values (gen_random_uuid()) returning id")).rows[0].id;
      const agent = (await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id;
      await tx.query(
        `insert into core.tasks (workspace_id, number, title, assignee_agent_id, status, waiting_on, created_by, created_authority)
         values ($1, 1, 't', $2, 'waiting_owner', null, '{"kind":"system"}', 'owner')`,
        [ws, agent],
      );
    });
    await expect(insert).rejects.toThrow(/check constraint/);
  } finally {
    await db.drop();
  }
});
