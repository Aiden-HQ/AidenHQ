// The kernel's wiring of the update path (plan p7 Task 5): the socket client the settings push through, the owner notices an
// update review or an updater alert becomes, and the checker-model call the update review is billed through.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { append, recordNotice } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { loadPrompts, PROMPTS_DIR } from "../loop/index.ts";
import { modelCall, type Models } from "../models/index.ts";
import { releaseUnstarted, stampGeneration, TASK_USD } from "../policy/index.ts";
import type { Billing } from "../runtime/index.ts";
import type { SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { Turn } from "../models/index.ts";
import { type OwnerNotice, type Refusals, type UpdateTarget } from "./review.ts";
import { createUpdateReviewer, githubDiff } from "./update-reviewer.ts";
import { createUpdateLoop, socketCall, startUpdateLoop, updaterClient, type FullClient } from "./updater-client.ts";

export const UPDATER_SOCKET = "/run/aidenhq/updater/updater.sock";
const VERDICT_TOKENS = 2_000;

/** The client for the updater socket, or undefined where there is none (a development run outside the release topology). */
export function socketClient(path: string): FullClient | undefined {
  return existsSync(dirname(path)) ? updaterClient(socketCall(path)) : undefined;
}

/** An owner alert recorded once (refusals and updater alerts are never muted or digested; the event's source id is the notice id), for the owner's channels to deliver. */
export function ownerNotice(store: Store, ws: WorkspaceId): OwnerNotice {
  return {

    async once(id, text) {
      await store.tx((tx) => recordNotice(tx, ws, { source: "core", key: `notice:${id}`, actor: { kind: "system" }, notice: { kind: "alert", text } }));
    },
  };
}

/** The `host.alert` event (its source id is the alert's, so a repeat is a no-op): what monitoring files a task from. */
export async function fileHostAlert(store: Store, ws: WorkspaceId, a: { id: string; text: string; severity: "warning" | "critical"; at: Date }): Promise<void> {
  await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `host.alert:${a.id}`, kind: "host.alert", actor: { kind: "system" }, body: { id: a.id, text: a.text, severity: a.severity, at: a.at.toISOString() } }));
}

/** A stopped service as the kernel's own event, once per episode (its source id is the alert's): monitoring files the task. */
function hostAlert(store: Store, ws: WorkspaceId, now: () => Date) {
  return {
    /** Answers whether a module subscribes to it (monitoring on): with none, nobody files the task and the owner is told instead. */
    async alert(id: string, text: string, core: boolean): Promise<boolean> {
      await fileHostAlert(store, ws, { id, text, severity: core ? "critical" : "warning", at: now() });
      return store.tx(async (tx) => {
        return (await tx.query(`select 1 from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and state = 'active' and filter->>'connection' = 'core' and filter->'kind' @> '"host.alert"'::jsonb limit 1`, [ws])).rowCount === 1;
      });
    },
  };
}

/** Refusals in `core.update_refusals`, keyed by manifest digest. */
export function updateRefusals(store: Store, ws: WorkspaceId): Refusals {
  return {
    async has(sha) {
      return (await store.pool.query("select 1 from core.update_refusals where workspace_id = $1 and manifest_sha256 = $2", [ws, sha])).rowCount === 1;
    },
    async add(t, reason) {
      await store.pool.query("insert into core.update_refusals (workspace_id, manifest_sha256, release, reason) values ($1, $2, $3, $4) on conflict do nothing", [ws, t.manifestSha256, t.release, reason.slice(0, 2_000)]);
    },
  };
}

type Deps = { store: Store; ws: WorkspaceId; models: Models; billing: Pick<Billing, "reserveKeyed" | "settleKeyed">; view: SettingsView; client: FullClient; now?(): Date };

/** Starts the poll that delivers the updater's alerts and checks for updates; returns the loop (`updateNow`) and its stop. */
export function startUpdates(d: Deps) {
  const prompts = loadPrompts(PROMPTS_DIR);
  // One id per process: a restart buys its own call rather than finding a reservation whose answer was lost. A refusal itself is
  // remembered by its owner notice.
  const boot = crypto.randomUUID();
  const ask = async (instructions: string, input: string, attempt: number) => {
    const pick = d.models.resolve("role:checker");
    const req = { model: pick.model, effort: pick.effort, instructions, input: [{ role: "user" as const, content: input }], tools: [], affinity: "update-review", maxOutput: VERDICT_TOKENS };
    const est = d.models.estimateUsd(req, TASK_USD);
    // Keyed by the input, the attempt and this process: each bounded try is its own billed call.
    const key = `update-review:${createHash("sha256").update(`${boot}:${attempt}:${input}`).digest("hex")}`;
    const held = await d.store.tx((tx) => d.billing.reserveKeyed(tx, d.ws, { key, component: "update-review", estimateUsd: est.usd }));
    if ("kind" in held) throw new Error(held.why);
    if (!held.fresh) throw new Error("this review call was already bought");
    // The billing's own stamp and release, so a call the provider refused before it started settles at zero.
    const out = await modelCall(d.models, { ...req, maxOutput: est.maxOutput }, { stamp: (id, gen) => d.store.tx((tx) => stampGeneration(tx, d.ws, id, gen)), release: (id) => d.store.tx((tx) => releaseUnstarted(tx, d.ws, id)) })(AbortSignal.timeout(120_000), key, held.id);
    await d.store.tx((tx) => d.billing.settleKeyed(tx, d.ws, key, out.receipt));
    const turn = Turn.parse(out.value);
    if (turn.kind !== "final") throw new Error("the reviewer's answer was not plain text");
    return turn.text;
  };
  const review = createUpdateReviewer({ instructions: prompts.reviewer.text, ask, diff: (t: UpdateTarget) => githubDiff(t) });
  const loop = createUpdateLoop({
    client: d.client,
    review,
    owner: ownerNotice(d.store, d.ws),
    host: hostAlert(d.store, d.ws, d.now ?? (() => new Date())),
    refusals: updateRefusals(d.store, d.ws),
    autoUpdate: () => d.view.get(d.ws, "auto_update") !== false && d.view.get(d.ws, "auto_update") !== "off",
    timezone: () => String(d.view.get(d.ws, "timezone") ?? "UTC"),
    now: d.now ?? (() => new Date()),
  });
  return { loop, ...startUpdateLoop(loop) };
}
