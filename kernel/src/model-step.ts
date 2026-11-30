// The model step's logic (/setup/model, reached from the board's Get started and Settings; admin.ts serves its pages): which
// providers can be signed in to (the provider modules' sign-ins, config/providers.json), the sign-in itself, finishing it, and the
// one write of the model picks (Settings). Finishing writes provider.json once (the kernel's own state: the chosen provider, its
// picks, the privacy acknowledgement, and that the sign-in and its probe passed), so the gateway never routes to a provider the
// owner hasn't finished. A sign-in that works finishes at once with the saved picks (where the account still lists them) or the
// provider's suggestion: Settings changes them later. Nothing here names a provider: a provider's variation is its module's sign-in
// and adapter (gateway/providers.ts).
import { type Adapter, type Signin, type SigninResult } from "./gateway/providers.ts";
import type { Picks, ProviderState } from "../sdk/src/provider.ts";
import type { ProviderSwitch } from "./provider-switch.ts";

export type ModelState = "ready" | "quota" | "auth";
type Failure = Extract<SigninResult, { ok: false }>;
type Outcome = { ok: true; switching?: true } | Failure;
const fail = (why: string): Failure => ({ ok: false, why });
const NOTICE_MS = 600_000;
export const ROLES = ["default", "checker", "advisor"] as const;
export type Role = (typeof ROLES)[number];
/** A device sign-in in progress, for one admin session: the code the owner types at `url`, until `expiresAt` (ms). */
export type DeviceAttempt = { id: string; account: string; code: string; url: string; expiresAt: number };
/** `lost`: this session has no attempt at all (they live in memory: a kernel restart drops them); `none`: a newer one replaced it. */
export type DevicePoll = { state: "pending"; attempt: DeviceAttempt } | { state: "done"; id: string; outcome: Outcome } | { state: "none" } | { state: "lost" };

export function createModelStep(o: {
  signins: () => Signin[];
  adapters: () => Adapter[];
  gw: { provider(): ProviderState; setProvider(s: ProviderState): void; paused(): ProviderState["paused"]; unpause(credential?: string, was?: NonNullable<ProviderState["paused"]>): void };
  /** The install's daily spend limit (settings.spend_day_usd). */
  dayCap?: () => number | undefined;
  log?: (msg: string, f?: Record<string, unknown>) => void;
  now?: () => number;
  /** Once the step is finished, choosing another provider is a switch (provider-switch.ts); `swaps` lists the saved recipes it would change. */
  switch?: ProviderSwitch;
  swaps?: (id: string) => Promise<string[]>;
}) {
  const now = o.now ?? Date.now;
  const signin = (id: string | null | undefined) => o.signins().find((x) => x.id === id);
  const adapter = (id: string) => o.adapters().find((a) => a.id === id);
  // The vendor account each provider's sign-in reported, until the step finishes.
  const accounts = new Map<string, string>();
  // A callback's outcome, by its state: the unauthenticated return page can't show it, so the owner's own page does.
  const notices = new Map<string, { id: string; outcome: Outcome; at: number }>();
  // Device sign-ins, by the admin session that began each (only that session's page polls it), and the poll running for one.
  const devices = new Map<string, DeviceAttempt>();
  // Each provider's suggestion from its last catalog read (Settings tags it in its pickers).
  const suggestedPicks = new Map<string, { picks: Picks; at: number }>();
  const reading = new Set<string>(); // a catalog read for a suggestion in flight
  const SUGGEST_MS = 300_000; // as long as a catalog is cached
  const suggestFrom = (id: string, a: Adapter, l: Awaited<ReturnType<Adapter["catalog"]>>) => { if (l.length) suggestedPicks.set(id, { picks: a.suggest(l), at: now() }); };
  const polling = new WeakMap<DeviceAttempt, Promise<DevicePoll>>();

  /**
   * Signed in, its probe passed and the step finished (latched), or an install from before the model step whose metered key
   * checked out (a plan, or a provider with a privacy notice, always finished the step).
   */
  const ready = (): boolean => {
    const s = o.gw.provider();
    const x = signin(s.provider);
    return Boolean(s.ready) || Boolean(x && adapter(x.id)?.billing !== "plan" && !x.privacy && x.signedIn());
  };
  /** Choosing a provider other than the finished step's own: a switch. */
  const switching = (id: string) => ready() && o.gw.provider().provider !== id;
  /** Once the step is finished another provider may be signed in only where a switch can follow (`/setup/model?switch=1`, from Settings). */
  const allowed = (id: string) => !ready() || o.gw.provider().provider === id || Boolean(o.switch);
  /** The button under a privacy line is the consent: recorded before the sign-in's first request to the vendor. */
  const consent = (x: Signin) => { if (x.privacy) o.log?.("model privacy notice accepted", { provider: x.id }); };


  /** The picks a finished sign-in starts with: the owner's saved ones where the account still lists them, else the suggestion. */
  async function startingPicks(id: string): Promise<Picks> {
    const a = adapter(id)!;
    const list = await a.catalog().catch(() => [] as Awaited<ReturnType<Adapter["catalog"]>>);
    const ids = list.filter((m) => m.tools).map((m) => m.id), picks = a.suggest(list);
    suggestFrom(id, a, list);
    const saved = o.gw.provider().picks[id];
    for (const r of ROLES) if (saved?.[r]?.model && (!ids.length || ids.includes(saved[r].model))) picks[r] = saved[r];
    return picks;
  }

  /** A provider whose sign-in works → the step finished on it (or the switch to it started). */
  async function complete(id: string): Promise<Outcome> {
    const x = signin(id), a = adapter(id);
    if (!x || !a || !allowed(id)) return fail("That provider can't be set up here.");
    if (!x.signedIn()) return fail(`Sign in to ${x.label} first.`);
    const picks = await startingPicks(id);
    // The state to save, built on the current one (read again after the probe: a pause may have landed while it ran).
    const build = (): ProviderState => {
      const old = o.gw.provider(), at = new Date(now()).toISOString();
      const account = accounts.get(id) ?? (old.provider === id ? old.account : undefined);
      const next: ProviderState = { ...old, provider: id, picks: { ...old.picks, [id]: picks }, ready: at, ...(x.privacy ? { privacy_ack: at } : {}) };
      if (account) next.account = account; else delete next.account;
      return next;
    };
    if (switching(id)) {
      // The state is written by the switch, once the finite jobs have finished (provider-switch.ts).
      const s = await o.switch!.start(build());
      if (s.blocked) return fail(s.blocked.join(" "));
      accounts.delete(id);
      return { ok: true, switching: true };
    }
    // Ready means a real reply: the chosen default answers a test call before the step is saved (a sign-in alone proves only
    // the tokens, not that the account can answer, e.g. a plan with its quota spent). A switch probes in provider-switch.ts.
    // The pause this probe answers for, read before it goes up: a reconnect in another tab while it runs can leave another login's
    // pause behind, which this answer must not clear.
    const before = o.gw.provider().paused;
    const probe = await a.probe(picks.default.model).catch((e: Error) => ({ message: e.message }));
    if (probe !== true) return fail(`${x.label} didn't answer a test call with ${picks.default.model}: ${probe.message}`);
    o.gw.setProvider(build());
    // A reconnect (a lost sign-in, a plan limit that has reset) goes again now, not at the next probe. Only the very pause read
    // before the probe is cleared (`was`): a pause another login set while it ran stays, and one a superseded login left (no
    // generation in force any more) is cleared too, as before.
    if (before && before.kind !== "switch") o.gw.unpause(before.credential, before);
    accounts.delete(id);
    o.log?.("model step finished", { provider: id });
    return { ok: true };
  }
  /** A sign-in's answer → finished (complete), or why not. */
  async function took(id: string, r: SigninResult): Promise<Outcome> {
    if (!r.ok) return r;
    if (r.account) accounts.set(id, r.account);
    return complete(id);
  }

  return {
    /** What the step offers: once finished only the chosen provider's, unless `all` (the switch page, `/setup/model?switch=1`). */
    signins: (all = false) => (ready() && !all ? o.signins().filter((x) => x.id === o.gw.provider().provider) : o.signins()),
    switching,
    current: () => o.gw.provider().provider,
    swaps: (id: string) => o.swaps?.(id) ?? Promise.resolve([] as string[]),
    switchStatus: () => o.switch?.status() ?? { state: "idle" as const },
    signin,
    ready,
    /** `ready` is the step's; `model_state` is apart from it: the provider's plan limit or lost sign-in, never clearing ready. */
    status(): { ready: boolean; model_state: ModelState } {
      const p = o.gw.paused();
      return { ready: ready(), model_state: p?.kind === "quota" || p?.kind === "auth" ? p.kind : "ready" };
    },
    billing: (id: string) => adapter(id)?.billing,
    /** The provider's suggested picks from its last catalog read (Settings tags them); none read yet: one starts, for the next view. */
    suggested(id: string): Picks | undefined {
      const have = suggestedPicks.get(id), a = adapter(id);
      if (a && (!have || now() - have.at > SUGGEST_MS) && !reading.has(id)) {
        reading.add(id);
        void a.catalog().then((l) => suggestFrom(id, a, l), () => {}).finally(() => reading.delete(id));
      }
      return have?.picks;
    },
    dayCap: () => o.dayCap?.(),
    /**
     * The owner's click on a provider: its way in. A device sign-in is kept for `session` (the page that began it polls it), and
     * its click is the privacy consent (the vendor sees the account once the code is approved).
     */
    async begin(id: string, account: string, origin: string, session: string) {
      const x = signin(id)!;
      const via = await x.begin(account, origin);
      if (via.device) {
        consent(x);
        for (const [k, v] of devices) if (now() > v.expiresAt) devices.delete(k);
        devices.set(session, { id, account, code: via.device.code, url: via.url, expiresAt: via.device.expiresAt });
      }
      return via;
    },
    /** The device sign-in this session began: still waiting, finished (the step's outcome), or none (never begun, expired, or done). */
    poll(session: string, code: string): Promise<DevicePoll> {
      const d = devices.get(session);
      // `code`: the one the asking page shows; a page whose attempt a newer one replaced (another tab) polls nothing.
      if (!d) return Promise.resolve({ state: "lost" });
      if (d.code !== code) return Promise.resolve({ state: "none" });
      // One vendor poll at a time per attempt (a newer attempt in this session polls on its own).
      const running = polling.get(d);
      if (running) return running;
      const run = (async (): Promise<DevicePoll> => {
        if (now() > d.expiresAt) { if (devices.get(session) === d) devices.delete(session); return { state: "done", id: d.id, outcome: fail("The code expired before it was approved. Start again for a new one.") }; }
        const x = signin(d.id);
        const r = x?.poll ? await x.poll(d.account, d.code).catch((e: Error) => fail(`The sign-in failed: ${e.message}`)) : fail("That provider has no device sign-in.");
        // A newer attempt began in this session while the vendor answered: this answer is the old one's; the page follows the new one.
        const cur = devices.get(session);
        if (cur !== d) return { state: "none" };
        if (r === "pending") return { state: "pending", attempt: d };
        devices.delete(session);
        return { state: "done", id: d.id, outcome: await took(d.id, r) };
      })().finally(() => polling.delete(d));
      polling.set(d, run);
      return run;
    },
    /**
     * The owner's paste (empty: check what is saved; `retry`) → signed in and the step finished, or why not. The button under the
     * privacy line is the consent, recorded before the sign-in's own check (the first inference the vendor sees).
     */
    async finish(id: string, account: string, pasted: string): Promise<Outcome> {
      const x = signin(id);
      if (!x || !allowed(id)) return fail("That provider can't be set up here.");
      consent(x);
      return took(id, await x.finish(account, pasted));
    },
    /** A vendor's return, by its state: which provider took it and what came of it; undefined when none did. */
    async callback(state: string, q: URLSearchParams): Promise<{ id: string } | undefined> {
      for (const [k, v] of notices) if (now() - v.at > NOTICE_MS) notices.delete(k);
      for (const x of o.signins()) {
        const r = await x.callback?.(state, q);
        if (!r) continue;
        const outcome = await took(x.id, r);
        notices.set(state, { id: x.id, outcome: outcome.ok ? { ok: true, ...(outcome.switching ? { switching: true as const } : {}) } : outcome, at: now() });
        return { id: x.id };
      }
    },
    /** What a callback came to, once (the owner's page shows it). */
    notice(state: string): { id: string; outcome: Outcome } | undefined {
      const n = notices.get(state);
      notices.delete(state);
      return n;
    },
    /**
     * Settings' one write of the active provider's picks: each role given must be one of the account's tool-capable models. A role
     * left out keeps its pick; a changed model keeps the role's effort.
     */
    async setPicks(want: Partial<Record<Role, unknown>>): Promise<{ ok: true; picks: Picks } | Failure> {
      if (!ready()) return fail("Connect a model first.");
      const sw = o.switch?.status().state;
      if (sw === "validating" || sw === "draining") return fail("A provider switch is running: change the models once it is done.");
      const id = o.gw.provider().provider, a = adapter(id), x = signin(id);
      if (!a) return fail("The active provider isn't installed.");
      const label = x?.label ?? id;
      const catalog = await a.catalog().catch(() => [] as Awaited<ReturnType<Adapter["catalog"]>>);
      suggestFrom(id, a, catalog);
      const list = catalog.filter((m) => m.tools).map((m) => m.id);
      // A switch that started (or finished) while the list was read owns the provider state now.
      const again = o.switch?.status().state;
      if (again === "validating" || again === "draining" || o.gw.provider().provider !== id) return fail("A provider switch is running: change the models once it is done.");
      const old = o.gw.provider().picks[id] ?? a.suggest([]);
      const next: Picks = { ...old };
      for (const r of ROLES) {
        const v = want[r];
        if (v === undefined) continue;
        if (typeof v !== "string" || !v.trim() || v.length > 200) return fail(`Choose a model for ${r}.`);
        if (v === old[r]?.model) continue;
        if (!list.length) return fail(`${label}'s model list couldn't be read. Try again.`);
        if (!list.includes(v)) return fail(`${v} isn't one of ${label}'s models.`);
        next[r] = { model: v, effort: old[r]?.effort ?? "" };
      }
      const cur = o.gw.provider();
      o.gw.setProvider({ ...cur, picks: { ...cur.picks, [id]: next } });
      o.log?.("model picks changed", { provider: id, roles: ROLES.filter((r) => want[r] !== undefined) });
      return { ok: true, picks: next };
    },
  };
}
export type ModelStep = ReturnType<typeof createModelStep>;
