import { expect } from "bun:test";
import { z } from "@aidenhq/core-sdk";
import { handled, type ShipWorld } from "./world.ts";

const effects = (v: unknown): Out[] => z.array(z.record(z.string(), z.unknown())).parse(v);
let pos = 100;
/** The next event position: every journey hands Ship events under positions of its own. */
export const nextPos = () => pos++;

export const REPO = "acme/api";
export type Out = Record<string, unknown>;
export const event = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(nextPos()), source: "github", kind, actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data, ...extra } });
export const op = async (x: ShipWorld, name: string, input: unknown): Promise<unknown> => {
  if (name.startsWith("subscriber:")) return handled(x, name, input);
  const r = await x.host.workers.invoke("ship", name, input, 20_000, {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value;
};
export const feedRaw = async (x: ShipWorld, ...events: unknown[]) => effects(await op(x, "subscriber:ship.on_github", { events }));
// The kernel's word that each status note a round sent was posted: most tests read Ship's rounds, not its delivery.
export const delivered = async (x: ShipWorld, out: Out[]) => {
  for (const e of out) if (e.kind === "call" && typeof e.ref === "string" && e.ref.startsWith("note:")) await said(x, e.ref, "pr_note", "delivered");
  return out;
};
export const feed = async (x: ShipWorld, ...events: unknown[]) => delivered(x, await feedRaw(x, ...events));
// The feed's `github.pr_state` (its snapshot of every open PR of the repo) as Ship's state-only subscription is handed it.
export const entry = (number: number, head: string, o: Record<string, unknown> = {}) => ({ number, head, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: [], reviews: "", checks: { state: "pending", failed: [] }, statuses: {}, ...o });
export const snapshot = async (x: ShipWorld, prs: unknown[], o: { reason?: string; tip?: string; position?: number } = {}) =>
  delivered(x, effects(await op(x, "subscriber:ship.on_state", { events: [{ position: String(o.position ?? nextPos()), source: "github", kind: "github.pr_state", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { v: 1, reason: o.reason ?? "change", fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: o.tip ?? "b1", prs } } }] })));
export const taskEvent = async (x: ShipWorld, kind: string, taskId: string, markers: string[] = []) => effects(await op(x, "subscriber:ship.on_task", { events: [{ position: String(nextPos()), kind, taskId, body: { number: 5, markers } }] }));
// A lifecycle event as the kernel sends it: `task.reopened` carries no body at all.
export const taskEventWith = async (x: ShipWorld, kind: string, taskId: string, body: unknown) => effects(await op(x, "subscriber:ship.on_task", { events: [{ position: String(nextPos()), kind, taskId, body }] }));
export const tick = async (x: ShipWorld) => effects(await op(x, "subscriber:ship.on_ship", { events: [{ position: String(nextPos()), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }));
// Ship's conflict repair, played through the test world's checks: the event starts it, and its check ends with conflicts no
// generator rewrites, so the Engineer's conflicts fix follows (both passes' effects, together).
export const RUNNING = { state: "running", result: null, receipt: null };
export const LEFTOVERS = { state: "exited", result: { result: JSON.stringify({ leftovers: ["src/a.ts"] }) }, receipt: { check: "x" } };
export const checkFinished = async (x: ShipWorld) => effects(await op(x, "subscriber:ship.on_task", { events: [{ position: String(nextPos()), kind: "check.finished", body: { sandbox: `chk_${x.checks.runs.length}` } }] }));
export const throughRepair = async (x: ShipWorld, ...events: unknown[]) => {
  const first = await feed(x, ...events);
  x.checks.view = LEFTOVERS;
  const then = await checkFinished(x);
  x.checks.view = RUNNING;
  return [...first, ...then];
};
export const rows = async (x: ShipWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
// What a PR waits on, as its round stored it (round.ts `WAITS`): every wait is derived again each round, none is a stored hold.
export const waitRow = async (x: ShipWorld, n?: number) => (await rows(x, `select state, wait_code, wait_why from mod_ship.adoptions${n === undefined ? "" : ` where number = ${n}`}`))[0];
// A PR's round made due now, as its own deadline passing would.
export const dueNow = (x: ShipWorld, n: number) => x.db.owner.pool.query("update mod_ship.due set next_at = now() where number = $1", [n]);
export const ship = { defaults: "cautious", repos: { [REPO]: "cautious" } };
// Ship's health once GitHub's merge refusals ended: the kernel took its ok and dropped the row, or (a kernel that does not take an
// ok's evidence yet) refused the ok, leaving the row while Ship's own record shows nothing is left to report.
export const recovered = async (x: ShipWorld) => {
  if ((await rows(x, "select detail from core.module_health where module = 'ship'"))[0] === undefined) return true;
  const left = (await rows(x, "select count(*)::int as n from mod_ship.adoptions where refused is not null and state = 'active'"))[0]?.n;
  return left === 0;
};
export const calls = (out: Out[], tool: string) => out.filter((e) => e.kind === "call" && e.tool === tool).map((e) => z.record(z.string(), z.unknown()).parse(e.args));
export const tasks = (out: Out[]) => out.filter((e) => e.kind === "create_task");
export const without = (out: Out[], ...tools: string[]) => out.filter((e) => !(e.kind === "call" && tools.includes(String(e.tool))));
// Ship's own merge at one head: the code host's gated write, as a call effect.
export const merge = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "github", tool: "pr_merge", args: { repo: REPO, number: n, head, ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }, ref: `merge:${REPO.toLowerCase()}#${n}@${head}` });
// The re-run asked at a head, moved past its grace so the head's red is judged again.
export const pastGrace = (x: ShipWorld) => x.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes' where kind = 'rerun'");

// The kernel's word on one of Ship's named writes.
export const said = (x: ShipWorld, ref: string, tool: string, result: string, why = "") =>
  op(x, "subscriber:ship.on_ship", { events: [{ position: String(nextPos()), source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref, connection: "github", tool, outcome: result, ...(why ? { why } : {}) } }] }).then(effects);
export const outcome = (x: ShipWorld, tool: string, args: Out, result: string, why: string) =>
  op(x, "subscriber:ship.on_ship", { events: [{ position: String(nextPos()), source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref: `merge:${String(args.repo).toLowerCase()}#${String(args.number)}@${String(args.head)}`, connection: "github", tool, outcome: result, why: why.replace(/^(failed|refused): /, "") } }] }).then(effects);

// Approval carry-forward: Ship's side. The approval-carry module is a stand-in that answers the verdict reads and records the dismissal.
export const dismiss = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "approval_carry", tool: "approval_carry_dismiss", args: { repo: REPO, number: n, head } });

// The App's approving review (legacy `github.approve`): asked at a head the branch rules need a review on, per the tier's `approve`.
export const approval = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "github_approve", tool: "pr_approve", args: { repo: REPO, number: n, head, ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }, ref: `approve:${REPO.toLowerCase()}#${n}@${head}` });

// Merge races (12-10): GitHub's merge state is advisory, and a refused or unsent merge is asked again within minutes on a doubling
// backoff (from a minute, at most an hour), never held; a move of the default branch brings the longest-waiting PR forward.
export const dueIn = async (x: ShipWorld, n: number) => Number((await rows(x, `select extract(epoch from next_at - now())::float8 as s from mod_ship.due where number = ${n}`))[0]?.s);
