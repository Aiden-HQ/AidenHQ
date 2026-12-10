import { createHash } from "node:crypto";
import { z } from "zod";
import { RUNNER_PREFIX, RunnerOrg, runnerRunId, type RunnerSpec, type RunView } from "../../launcher/protocol.ts";
import type { Store } from "../store/index.ts";
import { serialPass } from "../work/index.ts";
import type { LauncherClient } from "./client.ts";
import { errText } from "../kinds/index.ts";

// The self-hosted GitHub Actions runners (ported from legacy's aidenhq-ci-runner@ units, ops/ci-runner.sh and the code host's
// runner_token op). The plan comes from the module that provides `ci_runners` (how many runners each org asks for, the runner
// group, the repos served); this decides which orgs may have runners at all (the fleet org, the synced orgs and the product
// repo's org: what the owner's sign-in registers runners in), mints one registration token per container it starts, as the
// owner, and has the launcher start one fresh container per job. Nothing here is a row: the plan is the settings and the live
// set is the launcher's labelled containers. A token is never logged, stored or returned to anyone but the launcher.

export type RunnerPlan = { runners: { org: string; slots: number }[]; group: string; repos: string[] };
export const RunnerPlan = z.strictObject({ runners: z.array(z.strictObject({ org: z.string(), slots: z.number().int().min(0) })), group: z.string(), repos: z.array(z.string()) });
/** A mint GitHub refused: `scope` when the owner's sign-in lacks the permission (admin:org) or the org, `other` for the rest. */
export type Mint = { token: string } | { refused: "scope" | "other"; why: string };
type RunnerNeed = { label: string; value: string } | null;

export type RunnerDeps = {
  store: Store;
  launcher: Pick<LauncherClient, "runs" | "put" | "removeIdle">;
  /** The plan, or none while no loaded module provides it (every runner goes). Throws when it can't be read: nothing changes then. */
  plan(): Promise<RunnerPlan | undefined>;
  /** The fleet org and the other orgs the owner trusts (github_orgs, the product repo's org). */
  orgs(): Promise<{ fleet: string; trusted: string[] }>;
  mint(org: string): Promise<Mint>;
  /** Raises (or clears, with null) the GitHub card's line for one org's runners, told to the owner once. `since` is the outage's start, kept on the line so a restarted kernel files the same alert. */
  need(org: string, need: RunnerNeed, since?: number): Promise<void>;
  /** Raises the fleet's incident that an org's runners are down or cannot register (legacy's CiRunnerBackoff and CiRunnersDown), one per
   * outage (`since`), so a repeat is a no-op; `recovered` resolves it once the org's runners stayed up. */
  alert(org: string, since: number, text: string): Promise<void>;
  /** False while the incident cannot close yet (a delivery the owner settles first): the outage is kept and offered again.
   *  `evidence` says what was observed, for an outage that ended another way (the org left the plan). */
  recovered(org: string, since: number, evidence?: string): Promise<boolean>;
  /** The orgs whose runner incident is open, and its outage start: read once at the first pass. */
  outages(): Promise<{ org: string; since: number }[]>;
  /** The orgs whose line is up now and the outage start each carries (an earlier kernel's included), read once at the first pass so a stale line is cleared and an ongoing outage keeps its alert id. */
  raisedOrgs(): Promise<{ org: string; since?: number }[]>;
  whenOpen(): Promise<void>;
  now(): number;
};

// A refused mint waits 1 s, doubling to a minute (legacy's cap), and a wait older than 15 minutes is forgotten (a drain, an outage).
const BACKOFF_MAX_MS = 60_000;
const BACKOFF_STALE_MS = 15 * 60_000;
// Ten minutes refused at the cap is what legacy's CiRunnerBackoff alerted on: the owner is told then.
const TELL_AFTER_MS = 10 * 60_000;
// A runner gone this soon after it started took no job: its registration failed (a runner group that doesn't exist, say).
const QUICK_MS = 10_000;
const LOCK = "select pg_try_advisory_lock(hashtext('runner-reconciler')) as ok";
const UNLOCK = "select pg_advisory_unlock(hashtext('runner-reconciler'))";
const GEN = 1;

export type Desired = { id: string; org: string; spec: Omit<RunnerSpec, "token"> };

/** The runners the plan asks for that this install may register, and why each other org gets none. Pure. */
export function desiredRunners(plan: RunnerPlan | undefined, orgs: { fleet: string; trusted: string[] }): { want: Desired[]; refused: { org: string; why: string }[] } {
  if (!plan) return { want: [], refused: [] };
  const fleet = orgs.fleet.toLowerCase();
  const trusted = new Set([fleet, ...orgs.trusted.map((o) => o.toLowerCase())].filter(Boolean));
  const allowed = [...(orgs.fleet ? [`${orgs.fleet}/*`] : []), ...plan.repos.filter((r) => /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(r))];
  const want: Desired[] = [];
  const refused: { org: string; why: string }[] = [];
  for (const r of plan.runners) {
    if (r.slots < 1) continue;
    const org = r.org;
    if (!RunnerOrg.safeParse(org).success) refused.push({ org, why: "is not a GitHub org name" });
    else if (!trusted.has(org.toLowerCase())) refused.push({ org, why: "is not the fleet org, a synced organization (github_orgs) or the product repo's org" });
    // Only the fleet org's runners join its Default group; another org's join the restricted group the owner named, or wait.
    else if (org.toLowerCase() !== fleet && (!plan.group || plan.group.trim().toLowerCase() === "default")) refused.push({ org, why: "needs a runner group of its own (ci_org_runner_group): runners for an org other than the fleet org never join its Default group" });
    else if (!allowed.length) refused.push({ org, why: "serves no repository: set the fleet org or list repos (ci_runner_repos)" });
    else {
      const group = org.toLowerCase() === fleet ? undefined : plan.group;
      const config = createHash("sha256").update(JSON.stringify([org.toLowerCase(), group ?? null, [...allowed].sort()])).digest("hex").slice(0, 32);
      for (let n = 1; n <= r.slots; n++) want.push({ id: runnerRunId(org, n), org, spec: { kind: "runner", org, ...(group ? { group } : {}), allowed, config } });
    }
  }
  return { want, refused };
}

export function startRunners(d: RunnerDeps, o: { backstopMs: number } = { backstopMs: 5000 }) {
  let open = false;
  let closed = false;
  const opened = d.whenOpen().then(() => {
    open = true;
  });
  // Per slot (legacy: per unit): the next wait, when the next start may go, and when the failures began.
  const backoff = new Map<string, { delay: number; next: number; since: number; told: boolean; last: number }>();
  // The line this kernel raised for each org's runners, so a line is written once and cleared once, not on every pass.
  const raised = new Map<string, string>();
  // The outage start each raised line carries: the alert's id, kept across a restart so the same outage files once.
  const startedAt = new Map<string, number>();

  const raise = async (org: string, need: RunnerNeed, since?: number) => {
    const key = org.toLowerCase();
    const was = raised.get(key);
    if (need === null ? !was : was === need.value && startedAt.get(key) === since) return;
    try {
      await d.need(org, need, since);
      if (need) {
        raised.set(key, need.value);
        if (since !== undefined) startedAt.set(key, since);
        else startedAt.delete(key);
      } else {
        raised.delete(key);
        startedAt.delete(key);
      }
    } catch (e) {
      console.error("runners: recording the GitHub need failed", e instanceof Error ? e.message : e);
    }
  };

  // One alert per org per outage (its slots fail together), filed again until the append lands; cleared when the org's runners are healthy.
  // Its id carries when the outage began (kept on the org's line, so a restart resumes it), so a later outage is a new alert.
  const alerts = new Map<string, { since: number; filed: boolean }>();
  const alertOrg = async (org: string, since: number, detail: string) => {
    const key = org.toLowerCase();
    const a = alerts.get(key) ?? { since, filed: false };
    alerts.set(key, a);
    if (a.filed) return;
    try {
      await d.alert(org, a.since, `CI runners for ${org} are down or cannot register: ${detail}.`);
      a.filed = true;
    } catch (e) {
      console.error("runners: filing the alert failed", e instanceof Error ? e.message : e);
    }
  };

  /** A start that failed: no token, the launcher refused, or the runner ended within a few seconds of starting (GitHub refused its
   * registration). The org waits 1 s, doubling to a minute; a missing permission is the owner's to fix at once, anything else is
   * told after ten minutes of failures (an outage passes). */
  async function failed(slot: string, org: string, kind: "scope" | "other", why: string) {
    const now = d.now();
    const key = slot;
    const was = backoff.get(key);
    const fresh = !was || now - was.last > BACKOFF_STALE_MS;
    const delay = fresh ? 1000 : Math.min(was.delay * 2, BACKOFF_MAX_MS);
    const b = { delay, next: now + delay, since: fresh ? now : was.since, told: fresh ? false : was.told, last: now };
    backoff.set(key, b);
    console.error(`runners: ${slot}: ${why}; the next attempt waits ${delay / 1000}s`);
    // A line an earlier kernel left carries this outage's start: the same episode, so the alert keeps its id.
    const orgKey = org.toLowerCase();
    // An outage an earlier kernel raised continues as the same episode rather than opening a new one.
    const episode = startedAt.get(orgKey) ?? outages.get(orgKey) ?? b.since;
    const ongoing = startedAt.has(orgKey) || outages.has(orgKey);
    if (kind === "scope" || ongoing || now - b.since >= TELL_AFTER_MS || alerts.has(orgKey)) await alertOrg(org, episode, kind === "scope" ? `the owner's GitHub sign-in cannot manage ${org}'s runners (admin:org)` : why.slice(0, 150));
    // Only a missing permission is the owner's to act on (their GitHub card's line); any other outage is the fleet's incident alone.
    if (kind === "scope") {
      b.told = true;
      await raise(org, { label: `CI runners for ${org}`, value: `Reconnect GitHub and allow it to manage ${org}'s runners (admin:org); you must be an owner of ${org}.` }, episode);
    }
  }

  // When this kernel last started each slot's runner: one gone again within QUICK_MS never took a job (GitHub refused its registration).
  const started = new Map<string, number>();
  let seeded = false;
  const outages = new Map<string, number>();
  async function tick() {
    if (!seeded) {
      for (const l of await d.raisedOrgs()) {
        raised.set(l.org.toLowerCase(), "");
        if (l.since !== undefined) startedAt.set(l.org.toLowerCase(), l.since);
      }
      // The outages an earlier kernel raised as incidents (no owner line carries an ordinary one), so their recovery still closes them.
      for (const o of await d.outages()) if (!startedAt.has(o.org.toLowerCase())) outages.set(o.org.toLowerCase(), o.since);
      seeded = true;
    }
    let plan: RunnerPlan | undefined;
    let orgs: { fleet: string; trusted: string[] };
    try {
      [plan, orgs] = await Promise.all([d.plan(), d.orgs()]);
    } catch (e) {
      // A plan that can't be read changes nothing: the running runners stay.
      console.error("runners: the plan could not be read", e instanceof Error ? e.message : e);
      return;
    }
    const { want, refused } = desiredRunners(plan, orgs);
    for (const r of refused) await raise(r.org, { label: `CI runners for ${r.org}`, value: `None run: ${r.org} ${r.why}.` });
    const byId = new Map(want.map((w) => [w.id, w]));
    const live = (await d.launcher.runs()).filter((v) => v.id.startsWith(RUNNER_PREFIX));
    const running = new Map<string, RunView>();
    // The slots running the plan's own config: an old-config runner kept for its job is no evidence the plan's runner registers.
    const current = new Set<string>();
    for (const v of live) {
      const w = byId.get(v.id);
      // A runner no longer asked for, or started under an older plan, goes while idle; one running a job keeps it.
      if (v.state === "running" && w && v.config === w.spec.config) {
        running.set(v.id, v);
        // Up past the quick window by its own start time, whichever kernel started it.
        if (v.startedAt && d.now() - Date.parse(v.startedAt) >= QUICK_MS) current.add(v.id);
      }
      else if (!(await d.launcher.removeIdle(v.id, v.gen).catch((e: unknown) => (console.error(`runners: removing ${v.id} failed`, e instanceof Error ? e.message : e), true)))) running.set(v.id, v);
    }
    const now = d.now();
    for (const w of want) {
      const at = started.get(w.id);
      if (running.has(w.id)) {
        // Up past the quick window: it registered, so the org is healthy again.
        if (at === undefined || now - at >= QUICK_MS) {
          started.delete(w.id);
          backoff.delete(w.id);
          // The org's line goes once none of its slots is failing.
          if (!want.some((x) => x.org === w.org && backoff.has(x.id))) await raise(w.org, null);
        }
        continue;
      }
      if (at !== undefined) {
        started.delete(w.id);
        if (now - at < QUICK_MS) await failed(w.id, w.org, "other", "a runner ended within seconds of starting (its registration was refused: check the runner group exists)");
      }
      const b = backoff.get(w.id);
      if (b && d.now() < b.next) continue;
      // The org's trust is read again right before each mint: a grant revoked during this pass mints nothing more.
      const fresh = desiredRunners(plan, await d.orgs().catch(() => ({ fleet: "", trusted: [] })));
      if (!fresh.want.some((x) => x.id === w.id && x.spec.config === w.spec.config)) continue;
      const m = await d.mint(w.org).catch((e: unknown): Mint => ({ refused: "other", why: errText(e) }));
      if ("refused" in m) {
        await failed(w.id, w.org, m.refused, `no registration token (${m.why})`);
        continue;
      }
      const r = await d.launcher.put(w.id, { gen: GEN, spec: { ...w.spec, token: m.token } }).catch((e: unknown) => ({ refused: errText(e) }));
      if ("refused" in r) await failed(w.id, w.org, "other", `the launcher did not start it (${r.refused})`);
      else if ("busy" in r) await failed(w.id, w.org, "other", "the launcher is busy (pulling the runner image, or the CI firewall is not in place)");
      else started.set(w.id, d.now());
    }
    // An org's outage (the one this kernel filed, or the one an earlier kernel's line carries) is over only once every slot it asks
    // for is running its current config past the quick window: one runner up says nothing about a sibling that is missing.
    for (const org of new Set(want.map((w) => w.org))) {
      const key = org.toLowerCase();
      const since = alerts.get(key)?.since ?? startedAt.get(key) ?? outages.get(key);
      const slots = want.filter((w) => w.org === org);
      if (since === undefined || !slots.every((w) => current.has(w.id) && !started.has(w.id) && !backoff.has(w.id))) continue;
      try {
        if (!(await d.recovered(org, since))) continue;
        alerts.delete(key);
        startedAt.delete(key);
        outages.delete(key);
      } catch (e) {
        console.error("runners: resolving the alert failed", e instanceof Error ? e.message : e);
      }
    }
    const asked = new Set(want.map((w) => w.org.toLowerCase()));
    // An org the plan no longer asks for has no runners left to recover: that observation ends its outage and closes its
    // incident, rather than dropping the record and leaving the incident with no way to close.
    for (const key of new Set([...alerts.keys(), ...startedAt.keys(), ...outages.keys()])) {
      if (asked.has(key)) continue;
      const since = alerts.get(key)?.since ?? startedAt.get(key) ?? outages.get(key);
      try {
        if (since !== undefined && !(await d.recovered(key, since, `the plan no longer asks for ${key}'s runners, so its outage no longer applies.`))) continue;
      } catch (e) {
        console.error("runners: resolving a dropped org's outage failed", e instanceof Error ? e.message : e);
        continue;
      }
      alerts.delete(key);
      startedAt.delete(key);
      outages.delete(key);
    }
    // A slot no longer in the plan keeps no failure state: the org coming back starts clean.
    for (const id of [...backoff.keys(), ...started.keys()]) if (!byId.has(id)) (backoff.delete(id), started.delete(id));
    for (const org of [...raised.keys()]) if (!asked.has(org) && !refused.some((r) => r.org.toLowerCase() === org)) await raise(org, null);
  }

  async function pass() {
    if (!open || closed) return;
    const lock = await d.store.pool.connect();
    try {
      if (!(await lock.query(LOCK)).rows[0]?.ok) return;
      try {
        await tick();
      } finally {
        await lock.query(UNLOCK).catch(() => undefined);
      }
    } finally {
      lock.release();
    }
  }

  const loop = serialPass("runners", pass, o.backstopMs);
  void opened.then(() => loop.kick());
  return {
    /** A runner's container ended (the launcher's die hint): the next one starts now, not at the next backstop. */
    wake: () => loop.kick(),
    pass: async () => {
      await opened;
      await loop.run();
    },
    async close() {
      closed = true;
      await loop.close();
    },
  };
}

// GitHub's answer to a registration-token request.
const Token = z.looseObject({ token: z.string().min(1) });

/**
 * The org's one-hour registration token, asked as the owner (`POST /orgs/{org}/actions/runners/registration-token`, which
 * needs admin:org). `bearer` is the GitHub connection's default account's credential; `api` is GitHub's address (tests: a stub).
 * The token never leaves the answer: an error carries GitHub's message, scrubbed of both credentials.
 */
export async function mintRunnerToken(o: { org: string; bearer(): Promise<string | undefined>; api?: string; fetchImpl?: typeof fetch }): Promise<Mint> {
  const org = RunnerOrg.parse(o.org);
  const bearer = await o.bearer();
  if (!bearer) return { refused: "scope", why: "GitHub isn't connected" };
  const scrub = (s: string) => s.split(bearer).join("<redacted>");
  const res = await (o.fetchImpl ?? fetch)(`${(o.api ?? "https://api.github.com").replace(/\/$/, "")}/orgs/${encodeURIComponent(org)}/actions/runners/registration-token`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq" },
    signal: AbortSignal.timeout(30_000),
  }).catch((e: unknown) => ({ error: scrub(errText(e)) }));
  if ("error" in res) return { refused: "other", why: res.error };
  const body: unknown = await res.json().catch(() => undefined);
  if (res.status === 201 || res.status === 200) {
    const t = Token.safeParse(body);
    return t.success ? { token: t.data.token } : { refused: "other", why: "GitHub answered with no token" };
  }
  const message = scrub(z.looseObject({ message: z.string() }).safeParse(body).data?.message ?? `status ${res.status}`).slice(0, 200);
  // 401 (a revoked sign-in), 403 (no admin:org, or not an owner of the org) and 404 (an org the sign-in can't see) are the owner's to fix.
  if (res.status === 401 || res.status === 404 || (res.status === 403 && !/rate limit/i.test(message))) return { refused: "scope", why: `${res.status}: ${message}` };
  return { refused: "other", why: `${res.status}: ${message}` };
}
