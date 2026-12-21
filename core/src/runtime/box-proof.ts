import { z } from "zod";
import { AgentId, TaskId, type WorkspaceId, errText, OPEN_TASK } from "../kinds/index.ts";
import { AgentModels, ModelError, PROVIDER_IDS, ProviderIdSchema, ROLES, type Models, type ProviderId } from "../models/index.ts";
import type { ReviewTarget } from "../sandbox/index.ts";
import { lockProof, type Store, type Tx } from "../store/index.ts";
import { CANARY, createTask, notice, openIncidents, PROOF_FILER, ProofEvidence, proofCause, rekeyIncident, type IncidentPort, type ProofSpec, type ProofVerdict, type W } from "../work/index.ts";

// The release proof (docs/design: one real agent run per configured route): a task for the kernel's own proof agent whose one turn
// must call core__task_get on itself through the box's MCP, the way every agent's run does. Its verdict (loop/proof.ts) is the
// canary's incident for that route (`box:<harness>:<provider>:<model>`), and what graduation reads.

const PROOF_AGENT = "core-box-proof";
const FILER = PROOF_FILER;
const Evidence = ProofEvidence;

/** One route a configured agent run takes: the harness its provider runs on, the provider and the model. `unavailable`: the pick does not resolve. */
type BoxRoute = ProofSpec["route"];

/** The kernel's own proof agent: internal (no teammate list, no assignment tool reaches it), no module, no grants. */
async function proofAgent(tx: Tx, ws: WorkspaceId): Promise<AgentId> {
  const { rows } = await tx.query(
    `insert into core.agents (workspace_id, key, name, model, internal, max_parallel) values ($1, $2, 'Release proof', 'role:default', true, 4)
     on conflict (workspace_id, key) do update set internal = true, enabled = true where core.agents.module is null
     returning id`,
    [ws, PROOF_AGENT],
  );
  const id = rows[0]?.id ?? (await tx.query("select id from core.agents where workspace_id = $1 and key = $2 and module is null", [ws, PROOF_AGENT])).rows[0]?.id;
  if (!id) throw new Error(`agent key ${PROOF_AGENT} belongs to a module: the release proof has no agent`);
  return AgentId.parse(id);
}

const harnessOf = (p: ProviderId): BoxRoute["harness"] => (p === "claude" ? "claude" : "codex");
// A cause carries a model id as the incident key allows it.
const keyed = (model: string) => model.replace(/[^A-Za-z0-9_.:/@-]/g, "_").slice(0, 120);

export type Inventory = { provider: ProviderId; notConfigured: boolean; routes: BoxRoute[] };
// `configured`: the provider was set up (a key saved, a plan signed in once), whatever its sign-in says now.
type InventoryDeps = { store: Pick<Store, "tx">; ws: WorkspaceId; models: Pick<Models, "resolve" | "resolveAgent" | "provider">; configured(p: ProviderId): Promise<boolean> };

/** A provider connection that was ever made and is not switched off: connected, with a problem, or signed out since it last worked. */
export async function providerConnected(store: Pick<Store, "pool">, ws: WorkspaceId, p: ProviderId): Promise<boolean> {
  const c = (await store.pool.query("select status, last_ok_at from core.connections where workspace_id = $1 and name = $2", [ws, p])).rows[0];
  return c !== undefined && (c.status === "connected" || c.status === "problem" || (c.status === "needs_connect" && c.last_ok_at !== null));
}

/**
 * Every route the install's agent runs take now, on the provider in use: each role's pick, each enabled agent's own picks and
 * declared model, each enabled routine's model and each open task's pinned model. A pick that no longer resolves is a route of its
 * own, marked unavailable (its proof fails without a run). An unreadable inventory throws. `notConfigured`: the provider was never
 * connected (or the owner disabled it), so there is nothing to prove; an expired login is configured and its proof fails.
 */
async function boxInventory(d: InventoryDeps): Promise<Inventory> {
  const provider = d.models.provider();
  const harness = harnessOf(provider);
  return d.store.tx(async (tx) => {
    if (!(await d.configured(provider))) return { provider, notConfigured: true, routes: [] };
    const out = new Map<string, BoxRoute>();
    const add = (raw: string, pick: () => { model: string; effort: string }) => {
      try {
        const p = pick();
        const route = { harness, provider, model: p.model, effort: p.effort };
        if (!out.has(proofCause(route))) out.set(proofCause(route), route);
      } catch (e) {
        if (!(e instanceof ModelError)) throw e;
        const route = { harness, provider, model: keyed(raw), effort: "", unavailable: e.message.slice(0, 300) };
        if (!out.has(proofCause(route))) out.set(proofCause(route), route);
      }
    };
    // A model id a routine, task or agent declares is OpenRouter's; a role is whatever the provider in use picks for it.
    const declared = (id: string) => {
      const m = id.trim().replace(/^openrouter\//, "");
      if (m.startsWith("role:")) add(m, () => d.models.resolve(m));
      else if (m && provider === "openrouter") add(m, () => d.models.resolveAgent({ openrouter: { model: m, effort: "" } }, "default"));
    };
    for (const role of ROLES) add(`role:${role}`, () => d.models.resolve(`role:${role}`));
    const agents = await tx.query("select model, models from core.agents where workspace_id = $1 and enabled and not internal", [d.ws]);
    for (const r of agents.rows) {
      const models = AgentModels.parse(r.models ?? {});
      add("agent", () => d.models.resolveAgent(models, "default"));
      add("agent", () => d.models.resolveAgent(models, "chat"));
      declared(z.string().parse(r.model));
    }
    const routines = await tx.query(
      `select s.model from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       where s.workspace_id = $1 and not s.paused and a.enabled and s.model is not null and s.model <> ''`,
      [d.ws],
    );
    for (const r of routines.rows) declared(z.string().parse(r.model));
    const pinned = await tx.query(
      `select distinct executor->>'model' as model, executor->>'effort' as effort from core.tasks
       where workspace_id = $1 and ${OPEN_TASK()} and executor ? 'model' and not executor ? 'proof' and coalesce(executor->>'provider', $2) = $2`,
      [d.ws, provider],
    );
    for (const r of pinned.rows) {
      const m = z.string().parse(r.model);
      if (m.startsWith("role:")) add(m, () => d.models.resolve(m));
      else add(m, () => ({ model: m, effort: z.string().nullable().parse(r.effort) ?? d.models.resolve("role:default").effort }));
    }
    return { provider, notConfigured: false, routes: [...out.values()] };
  });
}

type Occasion = { kind: "reopen" } | { kind: "ask" } | { kind: "hour"; episode: string; hour: string };
type ProofRef = { cause: string; task: TaskId; number: number; verdict?: ProofVerdict["verdict"] | undefined; detail?: string | undefined; retried?: boolean | undefined };
type FiledProof = { ref: ProofRef; created: true; createdAt: Date } | { ref: ProofRef; created: false };
type OpenIncidentRow = Awaited<ReturnType<typeof openIncidents>>[number];

const releasePrefix = (release: string) => `box-proof:${release}|`;
const markerOf = (release: string, cause: string, occasion: string) => `${releasePrefix(release)}${cause}|${occasion}`;

/**
 * Files the proof of one route for this release, or joins the one that answers for it: a reopen joins this release's reopen proof
 * (a restart buys nothing); an owner's ask joins a proof running or passed for this release and route, and files a fresh one only
 * after a failed or inconclusive one; an hourly recheck is always its own evidence, once per hour and episode.
 */
async function fileProof(w: W, o: { release: string; route: BoxRoute; occasion: Occasion }): Promise<FiledProof> {
  const cause = proofCause(o.route);
  const prefix = markerOf(o.release, cause, "");
  await lockProof(w.tx, w.ws, prefix);
  const { rows } = await w.tx.query(
    `select m.marker, m.evidence, t.id, t.number, t.status from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.filer = $2 and starts_with(m.marker, $3) order by t.created_at desc`,
    [w.ws, FILER, prefix],
  );
  const known = rows.map((r) => ({ marker: String(r.marker), task: TaskId.parse(r.id), number: Number(r.number), open: r.status !== "done" && r.status !== "cancelled", ...Evidence.parse(r.evidence ?? {}) }));
  const ref = (k: (typeof known)[number]): ProofRef => ({ cause, task: k.task, number: k.number, verdict: k.verdict, detail: k.detail, retried: k.retried });
  const joined = (k: (typeof known)[number]): FiledProof => ({ ref: ref(k), created: false });
  let occasion: string;
  if (o.occasion.kind === "hour") {
    occasion = `hour:${o.occasion.episode}:${o.occasion.hour}`;
    // A proof of this route still running answers for this hour too: proofs of one route never overlap.
    const same = known.find((k) => k.marker === prefix + occasion || k.open);
    if (same) return joined(same);
  } else {
    const reopen = known.find((k) => k.marker === `${prefix}reopen`);
    if (o.occasion.kind === "reopen" && reopen) return joined(reopen);
    // A proof of this route still running (an hourly one included) answers the ask: proofs of one route never overlap.
    const running = known.find((k) => k.open);
    if (running) return joined(running);
    // Only the route's newest proof (an hourly recheck included) can stand for it: a pass a later failure followed is not reused.
    const current = known[0];
    if (current?.verdict === "pass") return joined(current);
    // A release's start files its one reopen proof whatever came before it; an ask after a non-pass is fresh evidence.
    occasion = o.occasion.kind === "reopen" || !reopen ? "reopen" : `ask:${known.filter((k) => k.marker.startsWith(`${prefix}ask:`)).length + 1}`;
  }
  // Settled against the episode open when the proof was filed: a pass resolves only what it was filed to recheck.
  const episode = o.occasion.kind === "hour" ? o.occasion.episode : (await openIncidents(w, CANARY)).find((i) => i.cause === cause)?.episode;
  const agent = await proofAgent(w.tx, w.ws);
  const task = await createTask(w, {
    title: `Release proof: ${o.route.model} on ${o.route.provider}`.slice(0, 200),
    body: "Release proof.",
    assignee: { agent },
    tools: ["core.task_get"],
    by: { kind: "system" },
    authority: "external",
    file: { key: prefix + occasion, filer: FILER, evidence: episode ? { episode } : {} },
  });
  const made = (await w.tx.query("select number, created_at from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0];
  const number = Number(made?.number);
  const createdAt = z.date().parse(made?.created_at);
  const spec: ProofSpec = { release: o.release, cause, route: o.route, number };
  await w.tx.query("update core.tasks set body = $3, executor = $4 where workspace_id = $1 and id = $2", [
    w.ws,
    task,
    `Call core__task_get with task ${number}, then answer ok in one word.`,
    JSON.stringify({ provider: o.route.provider, model: o.route.model, effort: o.route.effort, proof: spec }),
  ]);
  return { ref: { cause, task, number }, created: true, createdAt };
}

/** The newest proof task's immutable `created_at` for each route in this release, the anchor of the hourly recheck. */
async function proofBaselines(w: Pick<W, "tx" | "ws">, release: string): Promise<Map<string, Date>> {
  const { rows } = await w.tx.query(
    `select split_part(m.marker, '|', 2) as cause, max(t.created_at) as at
     from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.filer = $2 and starts_with(m.marker, $3)
     group by 1`,
    [w.ws, FILER, releasePrefix(release)],
  );
  return new Map(rows.map((r) => [String(r.cause), z.date().parse(r.at)]));
}

/** This release's proofs, newest first, each with its verdict once its run has finished. */
export async function proofResults(tx: Tx, ws: WorkspaceId, release: string): Promise<ProofRef[]> {
  const { rows } = await tx.query(
    `select split_part(m.marker, '|', 2) as cause, m.evidence, t.id, t.number from core.task_markers m
     join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.filer = $2 and starts_with(m.marker, $3) order by t.created_at desc`,
    [ws, FILER, releasePrefix(release)],
  );
  return rows.map((r) => {
    const e = Evidence.parse(r.evidence ?? {});
    return { cause: String(r.cause), task: TaskId.parse(r.id), number: Number(r.number), verdict: e.verdict, detail: e.detail, retried: e.retried };
  });
}

/**
 * Before either producer runs: an open incident the model probe raised for a route agents run on (`model:<provider>:responses:<model>`)
 * becomes that route's box incident, whole. One the review models still need stays, and so does every one while the review
 * inventory can't be read.
 */
async function carryForward(run: IncidentPort, ws: WorkspaceId, inv: Inventory, review: ReviewTarget[] | undefined): Promise<number> {
  if (!review) return 0;
  const reviewed = new Set(review.map((t) => `openrouter:${t.model}`));
  const box = new Map(inv.routes.filter((r) => !r.unavailable).map((r) => [`${r.provider}:${r.model}`, r]));
  return run(ws, async (w) => {
    let moved = 0;
    for (const i of await openIncidents(w, CANARY)) {
      const m = new RegExp(`^model:(${PROVIDER_IDS.join("|")}):responses:(.+)$`).exec(i.cause);
      const route = m ? box.get(`${m[1]}:${m[2]}`) : undefined;
      if (!m || !route || reviewed.has(`${m[1]}:${m[2]}`)) continue;
      if (await rekeyIncident(w, CANARY, i.cause, proofCause(route), { harness: route.harness, provider: route.provider, model: route.model })) moved++;
    }
    return moved;
  });
}

type BoxProofDeps = InventoryDeps & { release: string; run: IncidentPort; review?(): Promise<ReviewTarget[]>; log(msg: string, fields?: Record<string, unknown>): void };

/** Files (or joins) one proof per route the install's agents take now. */
export async function proveRelease(d: BoxProofDeps, occasion: Exclude<Occasion, { kind: "hour" }>): Promise<{ inventory: Inventory; proofs: ProofRef[] }> {
  const inventory = await boxInventory(d);
  const proofs: ProofRef[] = [];
  for (const route of inventory.routes) proofs.push((await d.run(d.ws, (w) => fileProof(w, { release: d.release, route, occasion }))).ref);
  return { inventory, proofs };
}

const BoxFacts = z.object({ harness: z.enum(["codex", "claude"]), provider: ProviderIdSchema, model: z.string().min(1) });
const RECHECK_MS = 60 * 60_000;
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
type RouteState = { baselineMs: number; nextAt: number; failures: number; fromProof: boolean };
// One scheduler per store, workspace and release: a gate that opens again replaces its loop instead of leaving a second timer.
const proofLoops = new WeakMap<object, Map<string, () => void>>();

const timeOf = (v: Date | string, missingMs: number): number => {
  const ms = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(ms) ? ms : missingMs;
};

/**
 * Once this release is open: the model probe's incidents for agent routes become box incidents (`carryForward`), then this release's
 * proofs are filed (`ready` settles after both, so the model probe starts only once its old causes have moved). Then an open box
 * incident gets a fresh proof of its route once an hour, due from its newest stored proof's created_at (an overdue one catches up
 * once at gate open); a failed recheck retries on a short bounded backoff and then returns to the hourly cadence.
 */
export function startBoxProof(d: BoxProofDeps & { everyMs?: number; now?(): Date }): { ready: Promise<void>; stop(): void; pass(): Promise<number> } {
  const intervalMs = d.everyMs ?? RECHECK_MS;
  const nowDate = () => d.now?.() ?? new Date();
  const fail = (what: string) => (e: unknown) => d.log(`release proof: ${what} failed`, { err: errText(e).slice(0, 300) });
  // Retry and join deadlines live in memory: a restart recomputes from stored timestamps, making at most one catch-up attempt per open.
  const routes = new Map<string, RouteState>();
  let globalFailures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<number> | undefined;

  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const retryDelay = (failures: number): number => (failures <= RETRY_MS.length ? RETRY_MS[failures - 1]! : intervalMs);
  const nextAtFor = (baselineMs: number, nowMs: number): number => Math.min(baselineMs, nowMs) + intervalMs;

  const globalBackoff = (): number => {
    globalFailures += 1;
    return retryDelay(globalFailures);
  };

  const failRoute = (cause: string, nowMs: number) => {
    const state = routes.get(cause);
    if (!state) return;
    const failures = state.failures + 1;
    // After the bounded retries are exhausted, the normal hourly cadence is anchored at this attempt so the stale baseline cannot re-fire at once.
    state.failures = failures <= RETRY_MS.length ? failures : 0;
    state.nextAt = nowMs + retryDelay(failures);
  };

  const noticeFailure = async (incident: OpenIncidentRow, e: unknown) => {
    try {
      await d.run(d.ws, (w) =>
        notice(w, incident.task, {
          body: `The hourly release proof recheck for ${incident.cause} failed before a proof task was created: ${errText(e).slice(0, 500)}. The kernel retries on its own and keeps the hourly schedule.`,
          by: { kind: "system" },
          effectKey: `box-proof-recheck:${incident.cause}|${incident.episode}`,
          item: "incident",
        }),
      );
    } catch (noticeError) {
      d.log("release proof: the recheck failure notice could not be recorded", { cause: incident.cause, err: errText(noticeError).slice(0, 300) });
    }
  };

  const nextDelay = (active: { incident: OpenIncidentRow }[], nowMs: number): number => {
    let earliest = Infinity;
    for (const { incident } of active) {
      const nextAt = routes.get(incident.cause)?.nextAt;
      if (nextAt !== undefined) earliest = Math.min(earliest, nextAt);
    }
    return earliest === Infinity ? intervalMs : Math.max(0, earliest - nowMs);
  };

  const recheck = async (): Promise<number> => {
    const nowMs = nowDate().getTime();
    let open: OpenIncidentRow[];
    try {
      open = (await d.run(d.ws, (w) => openIncidents(w, CANARY))).filter((i) => i.cause.startsWith("box:"));
    } catch (e) {
      d.log("release proof: could not read open incidents", { err: errText(e).slice(0, 300) });
      return globalBackoff();
    }
    // fileProof's lock and markers are keyed by cause, not by task: one open incident per route.
    const byCause = new Map<string, OpenIncidentRow>();
    for (const i of open) byCause.set(i.cause, i);
    for (const cause of routes.keys()) if (!byCause.has(cause)) routes.delete(cause);
    if (!byCause.size) {
      globalFailures = 0;
      return intervalMs;
    }

    const active: { incident: OpenIncidentRow; route: z.infer<typeof BoxFacts> }[] = [];
    for (const incident of byCause.values()) {
      const f = BoxFacts.safeParse(incident.facts);
      if (f.success) active.push({ incident, route: f.data });
    }
    if (!active.length) {
      globalFailures = 0;
      return intervalMs;
    }

    let baselines: Map<string, Date>;
    try {
      baselines = await d.run(d.ws, (w) => proofBaselines(w, d.release));
    } catch (e) {
      const failures = ++globalFailures;
      d.log("release proof: could not read proof timestamps", { err: errText(e).slice(0, 300) });
      for (const { incident } of active) {
        if (!routes.has(incident.cause)) {
          const rawMs = timeOf(incident.since, nowMs);
          routes.set(incident.cause, { baselineMs: rawMs, nextAt: nextAtFor(rawMs, nowMs), failures: 0, fromProof: false });
        }
        await noticeFailure(incident, e);
      }
      if (failures <= RETRY_MS.length) return retryDelay(failures);
      // Read retries are spent: fall back to the earliest stored/fallback deadline, or the hourly cadence if it is already overdue.
      const earliest = Math.min(...active.map(({ incident }) => routes.get(incident.cause)?.nextAt ?? nowMs));
      return earliest > nowMs ? earliest - nowMs : intervalMs;
    }
    globalFailures = 0;

    for (const { incident } of active) {
      const proofMs = baselines.get(incident.cause)?.getTime();
      const state = routes.get(incident.cause);
      if (!state) {
        const rawMs = proofMs ?? timeOf(incident.since, nowMs);
        routes.set(incident.cause, { baselineMs: rawMs, nextAt: nextAtFor(rawMs, nowMs), failures: 0, fromProof: proofMs !== undefined });
      } else if (proofMs !== undefined && (!state.fromProof || proofMs > state.baselineMs)) {
        if (!state.fromProof) {
          // A stored proof outranks the incident-time fallback a failed timestamp read left behind.
          state.baselineMs = proofMs;
          state.nextAt = nextAtFor(proofMs, nowMs);
        } else {
          // A newer proof (an ask or a reopen, say) anchors the next hour too; a future timestamp is clamped so skew cannot postpone it.
          state.baselineMs = proofMs;
          state.nextAt = Math.max(state.nextAt, nextAtFor(proofMs, nowMs));
          state.failures = 0;
        }
        state.fromProof = true;
      }
    }

    const due = active.filter(({ incident }) => (routes.get(incident.cause)?.nextAt ?? Infinity) <= nowMs);
    if (!due.length) return nextDelay(active, nowMs);

    let effort: Map<string, string>;
    try {
      effort = new Map((await boxInventory(d)).routes.map((r) => [proofCause(r), r.effort]));
    } catch (e) {
      d.log("release proof: the hourly recheck failed", { err: errText(e).slice(0, 300) });
      for (const { incident } of due) {
        await noticeFailure(incident, e);
        failRoute(incident.cause, nowDate().getTime());
      }
      return nextDelay(active, nowDate().getTime());
    }

    for (const { incident, route } of due) {
      const attemptMs = nowDate().getTime();
      const state = routes.get(incident.cause);
      if (!state || state.nextAt > attemptMs) continue;
      const hour = nowDate().toISOString().slice(0, 13);
      try {
        const filed = await d.run(d.ws, (w) =>
          fileProof(w, { release: d.release, route: { ...route, effort: effort.get(incident.cause) ?? "" }, occasion: { kind: "hour", episode: incident.episode, hour } }),
        );
        state.failures = 0;
        if (filed.created) {
          const rawMs = filed.createdAt.getTime();
          state.baselineMs = rawMs;
          state.nextAt = nextAtFor(rawMs, nowDate().getTime());
        } else {
          // Joined a running or same-hour proof: the attempt is its own baseline, so the route is not still overdue.
          state.nextAt = nowDate().getTime() + intervalMs;
        }
        state.fromProof = true;
      } catch (e) {
        d.log("release proof: the hourly recheck failed", { cause: incident.cause, episode: incident.episode, err: errText(e).slice(0, 300) });
        await noticeFailure(incident, e);
        failRoute(incident.cause, nowDate().getTime());
      }
    }
    return nextDelay(active, nowDate().getTime());
  };

  const arm = (delayMs: number) => {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void runPass();
    }, Math.max(0, delayMs));
  };

  const runPass = (): Promise<number> => {
    if (stopped) return Promise.resolve(0);
    if (running) return running;
    clearTimer();
    const task = (async (): Promise<number> => {
      let delay: number;
      try {
        delay = await recheck();
      } catch (e) {
        d.log("release proof: the hourly recheck failed", { err: errText(e).slice(0, 300) });
        delay = globalBackoff();
      }
      if (!stopped) arm(delay);
      return delay;
    })();
    running = task;
    void task.then(
      () => {
        if (running === task) running = undefined;
      },
      () => {
        if (running === task) running = undefined;
      },
    );
    return task;
  };

  const openRelease = async () => {
    const inventory = await boxInventory(d);
    const review = d.review ? await d.review().then((r) => r, () => undefined) : [];
    const moved = await carryForward(d.run, d.ws, inventory, review);
    if (moved) d.log("release proof: model incidents of agent routes moved to their box causes", { moved });
    if (inventory.notConfigured) return;
    for (const route of inventory.routes) await d.run(d.ws, (w) => fileProof(w, { release: d.release, route, occasion: { kind: "reopen" } }));
  };
  const ready = (async () => {
    await openRelease().catch(fail("the release's proofs"));
    await runPass();
  })();

  const key = `${d.ws}:${d.release}`;
  let bucket = proofLoops.get(d.store);
  if (!bucket) {
    bucket = new Map();
    proofLoops.set(d.store, bucket);
  }
  const loops = bucket;
  const stop = () => {
    stopped = true;
    clearTimer();
    if (loops.get(key) === stop) loops.delete(key);
  };
  loops.get(key)?.();
  loops.set(key, stop);
  return { ready, stop, pass: () => runPass() };
}
