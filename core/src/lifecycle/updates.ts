// The kernel's wiring of the update path (plan p7 Task 5): the socket client the settings push through, the owner notices an
// update review or an updater alert becomes, and the checker-model call the update review is billed through.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { append } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { loadPrompts, PROMPTS_DIR } from "../loop/index.ts";
import { modelCall, type Models } from "../models/index.ts";
import { TASK_USD } from "../policy/index.ts";
import type { Billing } from "../runtime/index.ts";
import type { SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { Turn } from "../models/index.ts";
import { type OwnerNotice, type UpdateTarget } from "./review.ts";
import { createUpdateReviewer, githubDiff } from "./update-reviewer.ts";
import { createUpdateLoop, socketCall, startUpdateLoop, updaterClient, type FullClient } from "./updater-client.ts";

export const UPDATER_SOCKET = "/run/aidenhq/updater/updater.sock";
const VERDICT_TOKENS = 2_000;

/** The client for the updater socket, or undefined where there is none (a development run outside the release topology). */
export function socketClient(path: string): FullClient | undefined {
  return existsSync(dirname(path)) ? updaterClient(socketCall(path)) : undefined;
}

/** An owner notice recorded once (the event's source id is the notice id), for the owner's channels to deliver. */
export function ownerNotice(store: Store, ws: WorkspaceId): OwnerNotice {
  return {
    async once(id, text) {
      await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `notice:${id}`, kind: "notice.owner", actor: { kind: "system" }, body: { text, urgency: "normal" } }));
    },
  };
}

type Deps = { store: Store; ws: WorkspaceId; models: Models; billing: Pick<Billing, "reserveKeyed" | "settleKeyed">; view: SettingsView; client: FullClient; now?(): Date };

/** Starts the poll that delivers the updater's alerts and checks for updates; returns the loop (`updateNow`) and its stop. */
export function startUpdates(d: Deps) {
  const prompts = loadPrompts(PROMPTS_DIR);
  const ask = async (instructions: string, input: string) => {
    const pick = d.models.resolve("role:checker");
    const req = { model: pick.model, effort: pick.effort, instructions, input: [{ role: "user" as const, content: input }], tools: [], affinity: "update-review", maxOutput: VERDICT_TOKENS };
    const est = d.models.estimateUsd(req, TASK_USD);
    // Keyed by the input, so the same update is bought once.
    const key = `update-review:${createHash("sha256").update(input).digest("hex")}`;
    const held = await d.store.tx((tx) => d.billing.reserveKeyed(tx, d.ws, { key, component: "update-review", estimateUsd: est.usd }));
    if ("kind" in held) throw new Error(held.why);
    if (!held.fresh) throw new Error("this update was already reviewed");
    const out = await modelCall(d.models, { ...req, maxOutput: est.maxOutput }, { stamp: async () => undefined, release: async () => undefined })(AbortSignal.timeout(120_000), key, held.id);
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
    autoUpdate: () => d.view.get(d.ws, "auto_update") !== false && d.view.get(d.ws, "auto_update") !== "off",
    timezone: () => String(d.view.get(d.ws, "timezone") ?? "UTC"),
    now: d.now ?? (() => new Date()),
  });
  return { loop, ...startUpdateLoop(loop) };
}
