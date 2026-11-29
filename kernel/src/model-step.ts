// The first-run model step's logic (/setup/model; admin.ts serves its pages): which providers can be signed in to (the provider
// modules' sign-ins, config/providers.json), the sign-in itself, and finishing the step. Finishing writes provider.json once
// (the kernel's own state: the chosen provider, its picks, the privacy acknowledgement, and that the sign-in and its probe
// passed), so the gateway never routes to a provider the owner hasn't finished. Nothing here names a provider: a provider's
// variation is its module's sign-in and adapter (gateway/providers.ts).
import { type Adapter, type Signin, type SigninResult } from "./gateway/providers.ts";
import type { Picks, ProviderState } from "../sdk/src/provider.ts";
import type { ProviderSwitch } from "./provider-switch.ts";

export type ModelState = "ready" | "quota" | "auth";
type Outcome = { ok: true; switching?: true } | Extract<SigninResult, { ok: false }>;
const fail = (why: string): Outcome => ({ ok: false, why });
const NOTICE_MS = 600_000;

export function createModelStep(o: {
  signins: () => Signin[];
  adapters: () => Adapter[];
  gw: { provider(): ProviderState; setProvider(s: ProviderState): void; paused(): ProviderState["paused"]; unpause(): void };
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

  /** Signed in, its probe passed and the step finished (latched), or an install from before the model step whose key checked out. */
  const ready = (): boolean => {
    const s = o.gw.provider();
    const x = signin(s.provider);
    return Boolean(s.ready) || Boolean(x && !needsConfirm(x) && x.signedIn());
  };
  /** Choosing a provider other than the finished step's own: a switch. */
  const switching = (id: string) => ready() && o.gw.provider().provider !== id;
  /** A provider needs its picks confirmed (a plan's models are the account's own) and its privacy notice acknowledged before the step finishes; a switch always confirms. */
  const needsConfirm = (x: Signin) => adapter(x.id)?.billing === "plan" || Boolean(x.privacy);
  const confirms = (x: Signin) => needsConfirm(x) || switching(x.id);

  async function suggest(id: string) {
    const a = adapter(id)!;
    const models = await a.catalog().catch(() => [] as Awaited<ReturnType<Adapter["catalog"]>>);
    const ids = models.filter((m) => m.tools).map((m) => m.id), picks = a.suggest(models);
    // A reconnect starts from the owner's saved picks, where the account still lists them.
    const saved = o.gw.provider().picks[id];
    for (const r of ["default", "checker"] as const) if (saved?.[r]?.model && (!ids.length || ids.includes(saved[r].model))) picks[r] = saved[r];
    return { picks, models: ids };
  }

  /** Once the step is finished another provider may be signed in only where a switch can follow (`/setup/model?switch=1`, from Settings). */
  const allowed = (id: string) => !ready() || o.gw.provider().provider === id || Boolean(o.switch);

  async function complete(id: string, want: { default?: string; checker?: string }, ack: boolean): Promise<Outcome> {
    const x = signin(id), a = adapter(id);
    if (!x || !a || !allowed(id)) return fail("That provider can't be set up here.");
    if (!x.signedIn()) return fail(`Sign in to ${x.label} first.`);
    if (x.privacy && !ack) return fail("Acknowledge the privacy notice to continue.");
    const { picks: sug, models } = await suggest(id);
    const pick = (asked: string | undefined, s: Picks["default"]) => {
      if (!asked || asked === s.model) return s;
      if (!models.includes(asked)) throw new Error(`${asked} isn't one of ${x.label}'s models.`);
      return { model: asked, effort: "" };
    };
    let picks: Picks;
    try { picks = { ...sug, default: pick(want.default, sug.default), checker: pick(want.checker, sug.checker) }; } catch (e) { return fail((e as Error).message); }
    // The state to save, built on the current one (read again after the probe: a pause may have landed while it ran).
    const build = (): ProviderState => {
      const old = o.gw.provider(), at = new Date(now()).toISOString();
      const account = accounts.get(id) ?? (old.provider === id ? old.account : undefined);
      const next: ProviderState = { ...old, provider: id, picks: { ...old.picks, [id]: picks }, ready: at, ...(x.privacy ? { privacy_ack: at } : {}) };
      if (account) next.account = account; else delete next.account;
      return next;
    };
    const next = build();
    if (switching(id)) {
      // The state is written by the switch, once the finite jobs have finished (provider-switch.ts).
      const s = await o.switch!.start(next);
      if (s.blocked) return fail(s.blocked.join(" "));
      accounts.delete(id);
      return { ok: true, switching: true };
    }
    // Ready means a real reply: the chosen default answers a test call before the step is saved (a sign-in alone proves only
    // the tokens, not that the account can answer, e.g. a plan with its quota spent). A switch probes in provider-switch.ts.
    const probe = await a.probe(picks.default.model).catch((e: Error) => ({ message: e.message }));
    if (probe !== true) return fail(`${x.label} didn't answer a test call with ${picks.default.model}: ${probe.message}`);
    o.gw.setProvider(build());
    // A reconnect (a lost sign-in, a plan limit that has reset) goes again now, not at the next probe.
    const p = o.gw.paused();
    if (p && p.kind !== "switch") o.gw.unpause();
    accounts.delete(id);
    o.log?.("model step finished", { provider: id });
    return { ok: true };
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
    confirms,
    suggest,
    billing: (id: string) => adapter(id)?.billing,
    dayCap: () => o.dayCap?.(),
    begin: (id: string, account: string, origin: string) => signin(id)!.begin(account, origin),
    /**
     * The owner's paste (empty: check what is saved) → signed in; `done`: nothing more to confirm, the step is finished.
     * `ack`: the privacy notice was accepted. A provider that declares one is refused before `finish`, whose probe is the
     * first inference the vendor sees: the notice comes before that, never after.
     */
    async finish(id: string, account: string, pasted: string, ack = false): Promise<Outcome & { done?: boolean }> {
      const x = signin(id);
      if (!x || !allowed(id)) return fail("That provider can't be set up here.");
      if (x.privacy && !ack) return fail("Acknowledge the privacy notice before connecting: the check after sign-in is the first request your provider sees.");
      const r = await x.finish(account, pasted);
      if (!r.ok) return r;
      if (r.account) accounts.set(id, r.account);
      if (confirms(x)) return { ok: true, done: false };
      const c = await complete(id, {}, false);
      return c.ok ? { ok: true, done: true } : c;
    },
    /** A vendor's return, by its state: which provider took it and what came of it; undefined when none did. */
    async callback(state: string, q: URLSearchParams): Promise<{ id: string } | undefined> {
      for (const [k, v] of notices) if (now() - v.at > NOTICE_MS) notices.delete(k);
      for (const x of o.signins()) {
        const r = await x.callback?.(state, q);
        if (!r) continue;
        if (r.ok && r.account) accounts.set(x.id, r.account);
        const outcome = r.ok && !confirms(x) ? await complete(x.id, {}, false) : r;
        notices.set(state, { id: x.id, outcome: outcome.ok ? { ok: true } : outcome, at: now() });
        return { id: x.id };
      }
    },
    /** What a callback came to, once (the owner's page shows it). */
    notice(state: string): { id: string; outcome: Outcome } | undefined {
      const n = notices.get(state);
      notices.delete(state);
      return n;
    },
    complete,
  };
}
export type ModelStep = ReturnType<typeof createModelStep>;
