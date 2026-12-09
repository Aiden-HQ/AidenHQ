import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { deploy, list, restart, show } from "../src/deploy.ts";
import { appCheck, appView } from "../src/render.ts";
import { awaitingDetail, FIRST_DEPLOY_S } from "../src/unready.ts";

// An app that is enabled and declared but has no generation on this core yet (a cutover starts a fresh deploy history, and the
// reconcile pass files the first deploy a minute or so later) used to read as a confirmed outage: `status: null` beside the app,
// a hard "isn't running" finding and "no healthy generation to restart". It is pending/unconfirmed instead. The stub host answers
// only what these paths read, so the assertions hold whatever the launcher would have said.

type Query = { sql: string; rows: Record<string, unknown>[] };
function host(answers: { status?: () => unknown; deploys?: Record<string, unknown>[]; facts?: () => unknown; list?: unknown; asks?: Record<string, unknown>[] }) {
  const queries: Query[] = [];
  const db: { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>; tx<T>(fn: (q: { query: typeof db.query }) => Promise<T>): Promise<T> } = {
    async query(sql: string) {
      queries.push({ sql, rows: [] });
      // `healthy()` asks only for healthy rows: the failed generation below is not one.
      if (sql.includes("from deploys")) {
        const rows = (answers.deploys ?? []).filter((d) => !sql.includes("state = 'healthy'") || d.state === "healthy");
        return { rows, rowCount: rows.length };
      }
      // The deploy asks of an app with no generation (`statusOfNoDeploy`): none unless the test gives one.
      if (sql.includes("from auto_deploys")) {
        const rows = answers.asks ?? [];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("insert into ops")) return { rows: [{ app: "x" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    async tx<T>(fn: (q: { query: typeof db.query }) => Promise<T>) {
      return fn({ query: db.query });
    },
  };
  const ctx = {
    call: { id: "call", signal: new AbortController().signal, deadline: () => Date.now() + 60_000 },
    db,
    async host(fn: string) {
      if (fn === "apps.status") return answers.status ? answers.status() : null;
      if (fn === "apps.list") return answers.list ?? [];
      if (fn === "apps.facts") return answers.facts ? answers.facts() : { running: false, healthy: false, state: null, health_path: "/api/health" };
      if (fn === "apps.previews") return { previews: [] };
      // The renderer's own refusal for an app with no address: app_view turns it into the unconfirmed answer.
      if (fn === "apps.render") throw new Error("app pad isn't running: deploy or restart it first");
      throw new Error(`unexpected host call ${fn}`);
    },
  } as unknown as HostApi;
  return { ctx, queries };
}

test("an app with no deploy row reads pending, and app_restart/app_check/app_view call it unconfirmed, never an outage", async () => {
  const { ctx } = host({ status: () => null, deploys: [], list: [{ name: "pad", module: "dash", owner: "pad-bot" }] });
  const line = awaitingDetail("pad");
  expect(line).toContain("awaits its first deploy");
  expect(line).not.toContain("no healthy generation");
  // app_status
  expect(await show({ name: "pad" }, ctx)).toMatchObject({ name: "pad", status: { state: "pending", detail: expect.stringMatching(/await(s|ing) its first deploy/) }, deploys: [] });
  // app_list keeps the row and says pending, never `status: null`.
  const listed = (await list(ctx)) as { name: string; status: unknown }[];
  expect(listed[0]).toMatchObject({ name: "pad", status: { state: "pending" } });
  // app_restart: awaiting its first deploy, not "no healthy generation".
  expect(await restart({ name: "pad" }, ctx)).toMatchObject({ ok: false, detail: expect.stringMatching(/await(s|ing) its first deploy/) });
  // app_check: unconfirmed, no hard finding.
  const checked = (await appCheck({ name: "pad" }, ctx)) as { unconfirmed?: boolean; ok: boolean; checks: { findings: { hard: boolean }[] }[] };
  expect(checked.unconfirmed).toBe(true);
  expect(checked.checks.flatMap((c) => c.findings).filter((f) => f.hard)).toEqual([]);
  // app_view: unconfirmed, with the pending reason rather than a bare "isn't running".
  const viewed = (await appView({ name: "pad" }, ctx)) as { unconfirmed?: boolean; error?: string };
  expect(viewed.unconfirmed).toBe(true);
  expect(viewed.error).toContain("awaits its first deploy");
  // The health tick's window is bounded (5-10 minutes).
  expect(FIRST_DEPLOY_S).toBeGreaterThanOrEqual(300);
  expect(FIRST_DEPLOY_S).toBeLessThanOrEqual(600);
});

test("once a deploy row exists the same reads judge the generation, not the pending state", async () => {
  // A failed generation with no healthy one behind it is a real outage again: restart says there is nothing healthy.
  const { ctx } = host({ status: () => null, deploys: [{ gen: 1, image: "x", sha: null, kind: "deploy", state: "failed", detail: "boom", at: "now" }] });
  expect(await show({ name: "pad" }, ctx)).toMatchObject({ status: null, deploys: [{ state: "failed" }] });
  expect(await restart({ name: "pad" }, ctx)).toMatchObject({ ok: false, detail: expect.stringContaining("no healthy generation") });
});

test("a deployed app whose route went away keeps app_view's refusal, not the pending answer", async () => {
  // A deploy row exists, so the not-running refusal is a real failure of the app's route, not "awaiting its first deploy".
  const { ctx } = host({ status: () => null, deploys: [{ gen: 1, image: "x", sha: null, kind: "deploy", state: "healthy", detail: null, at: "now" }] });
  await expect(appView({ name: "pad" }, ctx)).rejects.toThrow("isn't running");
});

test("an exhausted first deploy reads as its failure, not as still awaiting one", async () => {
  // The reconcile pass spent its tries and raised `build_failed`: `status` must not keep saying "awaiting its first deploy".
  const { ctx } = host({ status: () => null, deploys: [], list: [{ name: "pad", module: "dash", owner: "pad-bot" }], asks: [{ sha: null, tries: 3 }] });
  const failed = (await show({ name: "pad" }, ctx)) as { status: { state: string; detail: string } };
  expect(failed.status.state).toBe("unknown");
  expect(failed.status.detail).toContain("never got running after 3 tries");
  expect(failed.status.detail).not.toContain("awaiting its first deploy");
  const listed = (await list(ctx)) as { name: string; status: { state: string } }[];
  expect(listed[0]?.status.state).toBe("unknown");
  // One try in, the ask is still going: pending is right.
  const { ctx: running } = host({ status: () => null, deploys: [], asks: [{ sha: null, tries: 1 }] });
  expect(await show({ name: "pad" }, running)).toMatchObject({ status: { state: "pending" } });
});
