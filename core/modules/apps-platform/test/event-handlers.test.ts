// The change feed's and the local code host's handlers are events: they record and ask for the pass (`apps-platform.due`) and
// call nothing outbound; the pass (reconcile and previews) runs when `on_previews` gets the ask.
import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { onGithub, onPreviews } from "../src/previews.ts";
import { onPush } from "../src/reconcile.ts";
import worker from "../src/worker.ts";

const SHA = "a".repeat(40);
const push = (position: string) => ({ position, kind: "push", body: { resource: "Example-Org/dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: SHA } } });

/** A host whose database answers every query with no rows; `host` records each function it is asked for and answers from `answers`. */
function fake(answers: Record<string, unknown> = {}, stored: Record<string, unknown[]> = {}): { ctx: HostApi; calls: string[] } {
  const calls: string[] = [];
  const owed: Record<string, unknown>[] = [];
  // `stored`: the effects a delivery already recorded, by position, as a redelivery finds them.
  const query = async (sql: string, args: unknown[] = []) => {
    if (sql.startsWith("insert into preview_owed")) {
      owed.push({ position: args[0], seq: args[1], effect: JSON.parse(String(args[2])) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("delete from preview_owed")) return { rows: owed.splice(0), rowCount: owed.length };
    if (sql.startsWith("select position, effects, more from preview_deliveries")) {
      const positions = Array.isArray(args[0]) ? args[0].map(String) : [];
      const rows = positions.flatMap((position) => (stored[position] ? [{ position, effects: stored[position], more: false }] : []));
      return { rows, rowCount: rows.length };
    }
    const effects = sql.startsWith("select effects from preview_deliveries") ? stored[String(args[0])] : undefined;
    return effects ? { rows: [{ effects, more: false }], rowCount: 1 } : { rows: [], rowCount: 0 };
  };
  const ctx = {
    call: { deadline: () => Date.now() + 30_000, signal: new AbortController().signal },
    db: { query, tx: async (fn: (q: { query: typeof query }) => Promise<unknown>) => fn({ query }) },
    host: async (fn: string) => {
      calls.push(fn);
      if (!(fn in answers)) throw new Error(`an event handler called ${fn}`);
      return answers[fn];
    },
  } as unknown as HostApi;
  return { ctx, calls };
}

test("a branch move is recorded and asks for the pass; it files nothing itself", async () => {
  const { ctx, calls } = fake({ "apps.auto_deploying": [] });
  expect(await onPush([push("5"), push("6")], ctx)).toEqual([{ position: "6", kind: "emit", event: "apps-platform.due", body: {} }]);
  expect(calls).toEqual(["apps.auto_deploying"]);
  expect(await onPush([{ position: "7", kind: "pull_request.opened", body: {} }], ctx)).toEqual([]);
});

test("a PR event is recorded and asks for the pass; no preview is started or removed", async () => {
  const { ctx, calls } = fake();
  const opened = { position: "9", kind: "pull_request.opened", body: { resource: "Example-Org/dash", data: { number: 4, head: SHA, base_ref: "main", fork: false } } };
  expect(await onGithub({ events: [opened] }, ctx)).toEqual([{ position: "9", kind: "emit", event: "apps-platform.due", body: {} }]);
  expect(calls).toEqual([]);
});

test("the due ask runs the preview pass; a health tick alone does not", async () => {
  const { ctx, calls } = fake({ "apps.previewable": { apps: [] }, "apps.previews": { previews: [] } });
  expect(await onPreviews({ events: [{ position: "1", kind: "apps-platform.tick", body: { name: "health" } }] }, ctx)).toEqual({ effects: [], more: false });
  expect(calls).toEqual([]);
  expect(await onPreviews({ events: [{ position: "2", kind: "apps-platform.due", body: null }] }, ctx)).toEqual({ effects: [], more: false });
  expect(calls).toEqual(["apps.previewable", "apps.previews"]);
});

test("a redelivered batch returns no note an earlier delivery stored: the pass sends each once", async () => {
  const note = (position: string, pr: number) => ({ position, kind: "call", connection: "github", tool: "github_pr_note", args: { repo: "Example-Org/dash", number: pr }, ref: `preview:dash-pr-${pr}:a` });
  const { ctx } = fake({ "apps.auto_deploying": [], "apps.previewable": { apps: [] }, "apps.previews": { previews: [] } }, { "3": [note("3", 1), note("3", 2)] });
  const opened = { position: "4", kind: "pull_request.opened", body: { resource: "Example-Org/dash", data: { number: 4, head: SHA, base_ref: "main", fork: false } } };
  const out = await worker.ops?.subscriber?.("apps-platform.on_github", { events: [push("2"), { position: "3", kind: "pull_request.opened", body: {} }, opened] }, ctx);
  expect(out).toEqual([{ position: "4", kind: "emit", event: "apps-platform.due", body: {} }]);
  const pass = await worker.ops?.subscriber?.("apps-platform.on_previews", { events: [{ position: "10", kind: "apps-platform.due", body: null }] }, ctx);
  expect(pass).toEqual([{ ...note("10", 1), of: ["3"] }, { ...note("10", 2), of: ["3"] }]);
});
