// The kernel's wiring of the update path (plan p7 Task 5): the socket client the settings push through, the owner notices an
// update review or an updater alert becomes, and the checker-model call the update review is billed through.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { clip } from "@aidenhq/core-sdk";
import { append, fileDeploySettled, fileHostReboot, recordNotice } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { loadPrompts, PROMPTS_DIR } from "../loop/index.ts";
import { modelCall, type Models } from "../models/index.ts";
import { releaseUnstarted, stampGeneration, TASK_USD } from "../policy/index.ts";
import { compareCore, NIGHT_WINDOW } from "../updater/index.ts";
import { raiseIncident, resolveIncident, type IncidentPort } from "../work/index.ts";
import type { Billing } from "../runtime/index.ts";
import type { Settings, SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { Turn } from "../models/index.ts";
import { type OwnerNotice, type Refusals, type UpdateTarget } from "./review.ts";
import { checkModuleCompat, type AddedModule, type NextRelease } from "./module-compat.ts";
import { upgradeProblems } from "./problems.ts";
import { createUpdateReviewer, githubDiff } from "./update-reviewer.ts";
import { compareLink, createUpdateLoop, httpCall, PRODUCT_REPO, socketCall, type Deployed, startUpdateLoop, updaterClient, type FullClient } from "./updater-client.ts";

const UPDATER_SOCKET = "/run/aidenhq/updater/updater.sock";
const VERDICT_TOKENS = 2_000;

/** The client for the updater socket, or undefined where there is none (a development run outside the release topology). */
function socketClient(path: string): FullClient | undefined {
  return existsSync(dirname(path)) ? updaterClient(socketCall(path)) : undefined;
}

/** The updater over HTTP with a bearer key where it runs in another pod (`AIDENHQ_UPDATER_URL`, `AIDENHQ_UPDATER_KEY_FILE`), else its socket. */
export function updaterFor(env: Record<string, string | undefined>): FullClient | undefined {
  if (env.AIDENHQ_UPDATER_URL && env.AIDENHQ_UPDATER_KEY_FILE) return updaterClient(httpCall(env.AIDENHQ_UPDATER_URL, env.AIDENHQ_UPDATER_KEY_FILE));
  return socketClient(env.AIDENHQ_UPDATER_SOCKET ?? UPDATER_SOCKET);
}

/**
 * An owner notice recorded once (the event's source id is the notice id), for the owner's channels to deliver: an alert
 * (refusals and updater alerts, never muted or digested), or `info` for what needs no answer now.
 */
export function ownerNotice(store: Store, ws: WorkspaceId, kind: "alert" | "info" = "alert"): OwnerNotice {
  return {
    async once(id, text, each = kind, subject, under) {
      await store.tx(async (tx) => {
        if (under) await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [under.lock]);
        if (under?.want && !(await under.want(tx))) return;
        await recordNotice(tx, ws, { source: "core", key: `notice:${id}`, actor: { kind: "system" }, notice: { kind: each, text, ...(subject ? { subject } : {}) } });
      });
    },
  };
}

/** The updater's incidents, raised and resolved as `core:updater` for the fleet (`work/incidents.ts`), with or without a monitoring module. */
function hostIncidents(run: IncidentPort, ws: WorkspaceId) {
  return {
    async raise(a: { cause: string; episode: string; text: string; severity?: "critical" }) {
      // The first sentence names it; the whole text is the body.
      const title = clip(a.text.split(/(?<=\.)\s/)[0] ?? a.text, 200);
      await run(ws, (w) => raiseIncident(w, UPDATER, { cause: a.cause, episode: a.episode, title, body: a.text, ...(a.severity ? { severity: a.severity } : {}) }));
    },
    async resolve(a: { cause: string; episode: string; evidence: string }): Promise<boolean> {
      // `blocked` (a delivery the owner settles first): the recovery stays unacknowledged and is offered again on the next poll.
      return (await run(ws, (w) => resolveIncident(w, UPDATER, { cause: a.cause, episode: a.episode, evidence: clip(a.evidence, 500) }))) !== "blocked";
    },
  };
}
const UPDATER = "core:updater";

/** Refusals in `core.update_refusals`, keyed by manifest digest. */
export function updateRefusals(store: Store, ws: WorkspaceId): Refusals {
  return {
    async has(sha) {
      return (await store.pool.query("select 1 from core.update_refusals where workspace_id = $1 and manifest_sha256 = $2", [ws, sha])).rowCount === 1;
    },
    async add(t, reason) {
      // The refused update's own target is kept, so the owner's Retry re-runs exactly it: a newer release never stands in for it.
      await store.pool.query(
        "insert into core.update_refusals (workspace_id, manifest_sha256, release, kernel, manifest, reason) values ($1, $2, $3, $4, $5, $6) on conflict do nothing",
        [ws, t.manifestSha256, t.release, t.kernel, t.manifest === undefined ? null : JSON.stringify(t.manifest), reason.slice(0, 2_000)],
      );
    },
    async clear(sha) {
      await store.pool.query("delete from core.update_refusals where workspace_id = $1 and manifest_sha256 = $2", [ws, sha]);
    },
    async latest() {
      const { rows } = await store.pool.query("select release, manifest_sha256, kernel, manifest, reason, at from core.update_refusals where workspace_id = $1 and kernel is not null order by at desc limit 1", [ws]);
      const r = rows[0];
      if (!r) return undefined;
      return { release: String(r.release), manifestSha256: String(r.manifest_sha256), kernel: String(r.kernel), ...(r.manifest ? { manifest: r.manifest as Record<string, unknown> } : {}), reason: String(r.reason), at: new Date(r.at) }; // as: jsonb is the manifest the updater verified, kept whole
    },
  };
}

/** `added`: the loaded modules the install added (local and third-party), each with its declared module API range. */
type Deps = { store: Store; ws: WorkspaceId; incidents: IncidentPort; models: Models; billing: Pick<Billing, "reserveKeyed" | "settleKeyed">; view: SettingsView; client: FullClient; settings?: Pick<Settings, "catalog">; added?(): AddedModule[]; now?(): Date };

/** The loop's deps: the reviewer (a billed checker call), the owner notices and the durable refusals. */
function loopDeps(d: Deps) {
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
  return {
    client: d.client,
    review,
    owner: ownerNotice(d.store, d.ws),
    incidents: hostIncidents(d.incidents, d.ws),
    rebooted: (id: string, text: string, at: Date) => fileHostReboot(d.store, d.ws, { id, text, at }),
    deployed: (e: Deployed) => fileDeploySettled(d.store, d.ws, e),
    problems: upgradeProblems({
      store: d.store,
      ws: d.ws,
      // A report link to file needs no answer now: an info notice, never a page.
      owner: ownerNotice(d.store, d.ws, "info"),
      decl: (key) => d.settings?.catalog(d.ws).decl(key)?.module,
      // Upgrade problems go to the product's own repository, the one the release came from (owner, 2026-12-09).
      repo: () => PRODUCT_REPO,
      now: d.now ?? (() => new Date()),
    }),
    modules: { check: (next?: NextRelease) => checkModuleCompat({ store: d.store, ws: d.ws, run: d.incidents, added: d.added?.() ?? [], ...(next ? { next } : {}) }) },
    refusals: updateRefusals(d.store, d.ws),
    autoUpdate: () => d.view.get(d.ws, "auto_update") !== false && d.view.get(d.ws, "auto_update") !== "off",
    platform: () => d.view.get(d.ws, "exposure") === "gateway",
    timezone: () => String(d.view.get(d.ws, "timezone") ?? "UTC"),
    now: d.now ?? (() => new Date()),
  };
}

/** Starts the poll that delivers the updater's alerts and checks for updates; returns the loop (`updateNow`, `retryRefused`) and its stop. */
export function startUpdates(d: Deps) {
  const loop = createUpdateLoop(loopDeps(d));
  return { loop, ...startUpdateLoop(loop) };
}

/** What the Board's Updates page reads: what runs, what waits (with the compare link of every change in it), the install night and the last run. */
type OwnerUpdateStatus = {
  running: string | null;
  available: { release: string; notes: string[]; compare: string } | null;
  phase: string;
  settled: boolean;
  error: string | null;
  auto: boolean;
  timezone: string;
  window: { from: number; to: number };
  last: { release: string; outcome: "installed" | "failed"; at: string | null; why: string | null } | null;
};

type Refused = { release: string; manifestSha256: string; reason: string; at: Date };
/** The update loop's owner entry points for the Board: Update now, Retry, and the refusal Retry offers. */
export function ownerUpdates(d: Deps): { updateNow(): Promise<string>; retryRefused(manifestSha256?: string): Promise<string>; refused(): Promise<Refused | undefined>; status(): Promise<OwnerUpdateStatus> } {
  return {
    status: async () => {
      const s = await d.client.state();
      const auto = d.view.get(d.ws, "auto_update") !== false && d.view.get(d.ws, "auto_update") !== "off";
      const failed = s.phase.startsWith("failed");
      // The last run the updater knows: a failed one names its release; a settled one that replaced a release is the installed one.
      const last: OwnerUpdateStatus["last"] = failed
        ? { release: s.failed ?? s.available?.release ?? "the update", outcome: "failed", at: s.started, why: s.why ?? s.last_run.error ?? null }
        : s.running && s.previous && s.settled
          ? { release: s.running, outcome: "installed", at: s.started, why: null }
          : null;
      return {
        running: s.running,
        available: s.available && (!s.running || compareCore(s.available.release, s.running) > 0) ? { release: s.available.release, notes: s.available.notes, compare: compareLink(s.running_kernel, s.available.kernel) } : null,
        phase: s.phase,
        settled: s.phase === "good" || s.phase === "none" || failed,
        error: s.last_run.error ?? null,
        auto,
        timezone: String(d.view.get(d.ws, "timezone") ?? "UTC"),
        window: NIGHT_WINDOW,
        last,
      };
    },
    updateNow: () => createUpdateLoop(loopDeps(d)).updateNow(),
    retryRefused: (manifestSha256?: string) => createUpdateLoop(loopDeps(d)).retryRefused(manifestSha256),
    refused: () => refusedUpdate(d),
  };
}

/** The newest refused update, for the Settings page's Retry control: its release, why it was refused, and its manifest digest (the Retry names it), or nothing. A refusal the running release already superseded is not offered. */
export async function refusedUpdate(d: Pick<Deps, "store" | "ws" | "client">): Promise<Refused | undefined> {
  const r = await updateRefusals(d.store, d.ws).latest();
  if (!r) return undefined;
  const s = await d.client.state();
  if (s.running && compareCore(r.release, s.running) <= 0) return undefined;
  return { release: r.release, manifestSha256: r.manifestSha256, reason: r.reason, at: r.at };
}
