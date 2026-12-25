// A module's setup flows as the Board and the chief of staff's chat read them: which flows fit the settings now, each step's
// words filled, the connections' sign-ins as the manifests declare them, and the steps the owner presses (an action, a redirect round
// trip, a pasted secret).
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { SetupPort, ConnectionDecl } from "./connections.ts";
import { isMap, refuse, type Refusal, type UserId, type WorkspaceId, log } from "../kinds/index.ts";
import { ADDED_MODULE, authOf, ownerAction, redirectOf, resolveRoute, signingSecret, signinOrigin, type ModuleHost } from "../modhost/index.ts";
import type { Settings } from "../settings/index.ts";
import type { Writes } from "../writes/index.ts";
import type { Manifest } from "@aidenhq/core-sdk";

/**
 * A module's setup flows that fit its settings now: a flow's `when` names values of the module's own settings (Slack's bot has a
 * Socket Mode way and an Events API way). `setting` reads one as saved, else its declared default; without it (the chat's guide and
 * a caller with no settings) every flow is offered.
 */
const flowsNow = (module: string, manifest: Manifest, setting?: (module: string, key: string) => unknown): NonNullable<Manifest["setup_flows"]> => {
  const flows = manifest.setup_flows ?? [];
  if (!setting) return flows;
  return flows.filter((f) => !f.when || Object.entries(f.when).every(([key, want]) => (setting(module, key) ?? manifest.settings?.[key]?.default) === want));
};

/**
 * What each module's manifest says of its connections and sign-ins. The route is the one for the board's own address;
 * 3a's sign-in decides each attempt's own route from the request it starts with. A connection needs a person when it has a
 * sign-in or a setup flow that pastes its credential, or when the owner added it; every other one (a module's own worker, a
 * token the kernel holds) is `internal`: no tile while it works, and one when it has a problem.
 */
export function declsOf(modules: Iterable<{ name: string; manifest: Manifest }>, board: URL | undefined, setting?: (module: string, key: string) => unknown): ConnectionDecl[] {
  const mods = [...modules];
  return mods.flatMap((m) =>
    Object.entries(m.manifest.connections ?? {}).map(([name, c]): ConnectionDecl => {
      const added = m.name === ADDED_MODULE;
      // A pairing step waits on the connection it names in `pending_on`, else on the attesting one; its pairing is read from the attesting one.
      const pending = (m.manifest.setup_flows ?? []).flatMap((f) => f.steps).find((x) => x.kind === "wait" && x.pairs !== undefined && (x.pending_on ?? x.pairs) === name);
      const pairs = pending?.kind === "wait" ? pending.pairs : undefined;
      const base = { name, module: m.name, title: c.title ?? m.manifest.title, ...(c.about ? { about: c.about } : {}), kind: "connection" as const, ...(c.optional ? { optional: true } : {}), ...(pairs ? { pairs } : {}), ...(c.accounts === "many" ? { many: true } : {}), ...(added ? { added: true } : {}) };
      const s = (m.manifest.signins ?? []).find((x) => x.connection === name);
      if (!s) {
        const secret = signingSecret(authOf(c));
        const flow = secret ? flowsNow(m.name, m.manifest, setting).find((f) => f.steps.some((x) => x.kind === "paste" && x.secret === secret)) : undefined;
        if (flow) return { ...base, ...(c.why ? { why: c.why } : {}), setup: { flow: flow.id, done: false } };
        return added ? base : { ...base, internal: true };
      }
      const auth = authOf(c);
      const adapter = auth.kind === "pairing";
      const oauth = auth.kind === "oauth" ? auth : undefined;
      const redirect = redirectOf(s.route, oauth?.register, board, (key) => setting?.(m.name, key) ?? m.manifest.settings?.[key]?.default);
      const route = resolveRoute({ redirect, ...(s.route.named_host ? { namedHost: true } : {}), ...(board ? { board } : {}), host: board?.host ?? "", signedBefore: false, ...(s.route.also_loopback ? { alsoLoopback: true } : {}) });
      const mode = adapter ? "qr" : oauth?.device ? "device" : oauth ? "redirect" : "none";
      const optional = oauth?.scopes.optional ?? {};
      // Ticked to start: the module's recommended groups, and a group named for a loaded module that requires this one (github's `ci` while the ci module runs its runners).
      const wanted = (id: string) => oauth?.scopes.recommended?.includes(id) === true || mods.some((x) => x.name === id && x.manifest.requires?.includes(m.name) === true);
      const groups = Object.entries(optional).map(([id, scopes]) => ({ id, label: oauth?.scopes.labels?.[id] ?? id, scopes, on: wanted(id) }));
      // The setup flow that pastes the sign-in app's client id or secret: where a refused app is fixed.
      const client = [oauth?.client?.id_secret, oauth?.client?.secret_secret].filter((x): x is string => x !== undefined);
      const app = client.length ? flowsNow(m.name, m.manifest, setting).find((f) => f.steps.some((x) => x.kind === "paste" && x.secret !== undefined && client.includes(x.secret))) : undefined;
      return { ...base, why: s.missing, ...(app ? { appSetup: app.id } : {}), signin: { id: s.id, label: s.label, callbackPath: s.callback_path ?? `/${s.id}/callback`, mode, ...(s.phone ? { phone: true } : {}), ...(groups.length ? { groups } : {}), route } };
    }),
  );
}

// A module's setup flows (its manifest's `setup_flows`): a step that names an op runs it in the module's worker; a paste
// step without one stores its secret, checked as any pasted secret is.
const SETUP_MS = 30_000;
type Step = NonNullable<Manifest["setup_flows"]>[number]["steps"][number];
/** The scopes a module's sign-ins always ask for, for a step's `{scopes}` (a vendor's console wants them pasted). On a line of its
 *  own it is one code block, copied whole; inside a sentence each is inline code. */
function scopesOf(manifest: Manifest | undefined): (text: string) => string {
  const asked = Object.values(manifest?.connections ?? {}).flatMap((c) => {
    const auth = authOf(c);
    return auth.kind === "oauth" ? auth.scopes.always : [];
  });
  const scopes = [...new Set(asked)];
  return (text) =>
    text
      .replace(/^([ \t]*)\{scopes\}[ \t]*$/gm, (_, indent: string) => ["```", ...scopes, "```"].map((line) => indent + line).join("\n"))
      .split("{scopes}")
      .join(scopes.map((x) => `\`${x}\``).join("\n   "));
}
/** A module's setup flows with each step's `{scopes}` filled: what the Board's setup page and the chief of staff's chat read. */
export function setupFlows(m: ModuleHost, module: string, setting?: (module: string, key: string) => unknown): ReturnType<SetupPort["flows"]> {
  const loaded = m.registry.modules.get(module);
  if (!loaded?.manifest.setup_flows) return undefined;
  // `{settings.<key>}`: the module's own setting as saved (empty when unset), such as the app id a step's link opens.
  const scopes = scopesOf(loaded.manifest);
  const fill = (text: string) => scopes(text).replace(/\{settings\.([a-z0-9_]+)\}/g, (_, key: string) => (loaded.manifest.settings?.[key] ? String(setting?.(module, key) ?? "") : ""));
  const shown = (s: Step) => {
    const base = { id: s.id, kind: s.kind, ...(s.title ? { title: s.title } : {}), ...(s.text ? { text: fill(s.text) } : {}) };
    switch (s.kind) {
      case "paste":
        return { ...base, ...(s.if_unsaved ? { if_unsaved: true } : {}), ...(s.client_file ? { client_file: s.client_file } : {}), ...(s.secret ? { secret: s.secret } : {}), ...(s.secret && m.secrets.saved(module, s.secret) ? { saved: true } : {}) };
      case "choose":
        return { ...base, ...(s.values ? { values: s.values } : {}) };
      case "action":
        return { ...base, ...(s.ask ? { ask: s.ask } : {}) };
      case "wait":
        return { ...base, ...(s.pairs ? { pairs: s.pairs } : {}), ...(s.link ? { link: s.link } : {}), ...(s.confirm ? { confirm: s.confirm } : {}), ...(s.check ? { check: s.check } : {}) };
      case "redirect":
        return { ...base, ...(s.ask ? { ask: s.ask } : {}), ...(s.remember && Object.values(s.remember).every((k) => String(setting?.(module, k) ?? "") !== "") ? { saved: true } : {}) };
    }
  };
  return flowsNow(module, loaded.manifest, setting).map((f) => ({ id: f.id, label: f.label, steps: f.steps.map(shown) }));
}
/** An action's fixed arguments with `{signin_url}` filled: where a vendor that refuses an IP host sends the browser back (signinOrigin of the board's https address); an argument that names it is dropped when the board has no https address. */
export function setupArgs(args: Record<string, unknown> | undefined, https: URL | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args ?? {}).flatMap(([k, v]) => (v !== "{signin_url}" ? [[k, v]] : https ? [[k, signinOrigin(https)]] : [])));
}
const REDIRECT_MS = 10 * 60_000;
/** Where a redirect step sends the browser: a page (GET), or a form posted to it (GitHub's App manifest). */
const RedirectTo = z.strictObject({ url: z.url({ protocol: /^https$/ }), form: z.record(z.string(), z.string()).optional() });
type Trip = { ws: WorkspaceId; module: string; flow: string; step: string; user: UserId; at: number; to: z.infer<typeof RedirectTo> };
export function setupPort(m: ModuleHost, settings: Settings, writes: Pick<Writes, "ownerWrite">, https: URL | undefined, setting: (ws: WorkspaceId, module: string, key: string) => unknown): SetupPort {
  const module_ = (module: string) => m.registry.modules.get(module);
  const flowsOf = (module: string) => module_(module)?.manifest.setup_flows;
  // A write's credential saves that failed: the page shows them and reopens each secret's step.
  const unsavedOf = (result: unknown): { secret: string; why: string }[] | undefined => {
    if (!isMap(result) || !Array.isArray(result.unsaved)) return undefined;
    const items = result.unsaved.flatMap((x) => (isMap(x) && typeof x.secret === "string" && typeof x.why === "string" ? [{ secret: x.secret, why: x.why }] : []));
    return items.length ? items : undefined;
  };
  // An action's `remember`: fields of its answer saved as the module's own settings, the owner's own change (Slack's new app's id).
  const remember = async (ws: WorkspaceId, module: string, fields: Record<string, string>, result: unknown, user: UserId) => {
    const changes = [];
    for (const [field, key] of Object.entries(fields)) {
      const value = isMap(result) ? result[field] : undefined;
      if (typeof value !== "string" || !module_(module)?.manifest.settings?.[key]) continue;
      changes.push({ subject: { kind: "setting" as const, key }, value, base: (await settings.read(ws, [{ kind: "setting", key }]))[0]?.rev ?? 0 });
    }
    const saved = changes.length ? await settings.ownerSave(ws, user, changes, "board") : undefined;
    if (saved && "kind" in saved) log("error", "setup", `${module} could not remember ${Object.values(fields).join(", ")}: ${saved.why}`);
  };
  // An action's `forget`: secrets a new identity makes stale (Slack's bot token after Create makes a new app) are cleared, so their paste step asks again.
  const forgetSecrets = async (ws: WorkspaceId, module: string, secrets: string[]) => {
    for (const name of secrets) {
      const cleared = await m.secrets.ownerSave(module, name, "");
      if ("kind" in cleared) log("error", "setup", `${module} could not forget ${name}: ${cleared.why}`);
    }
  };
  // A redirect's round trips in flight: single use, the owner who pressed only, for REDIRECT_MS. In memory: a restart asks for a new press.
  const trips = new Map<string, Trip>();
  const tripOf = (ws: WorkspaceId, module: string, state: string, user: UserId): Trip | Refusal => {
    const t = trips.get(state);
    if (!t || t.ws !== ws || t.module !== module || Date.now() - t.at > REDIRECT_MS) return refuse("expired", "that setup link expired or was already used: press the step again");
    if (t.user !== user) return refuse("not_owner", "this setup was started by another person: press the step yourself");
    return t;
  };
  return {
    flows: (ws, module) => setupFlows(m, module, (mod, key) => setting(ws, mod, key)),
    go: (ws, module, state, user) => {
      const t = tripOf(ws, module, state, user);
      return "kind" in t ? t : t.to;
    },
    async back(ws, module, state, user, query) {
      const t = tripOf(ws, module, state, user);
      // Spent whatever the vendor answered: a state never redeems twice.
      trips.delete(state);
      if ("kind" in t) return t;
      const s = flowsOf(module)?.find((f) => f.id === t.flow)?.steps.find((x) => x.id === t.step);
      if (s?.kind !== "redirect") return refuse("not_found", `${module} has no setup step ${t.flow}.${t.step}`);
      const r = await m.workers.invoke(module, s.finish, { query }, SETUP_MS);
      if (!("ok" in r)) return refuse(r.error === "no_handler" ? "not_found" : "refused", r.why);
      if (s.remember) await remember(ws, module, s.remember, r.value, user);
      return { flow: t.flow, step: t.step };
    },
    async run(ws, module, flow, step, input, press) {
      const s = flowsOf(module)?.find((f) => f.id === flow)?.steps.find((x) => x.id === step);
      if (!s) return refuse("not_found", `${module} has no setup step ${flow}.${step}`);
      // The vendor sends the browser back to the board address the owner pressed on, whatever the exposure (loopback, tailnet, a domain).
      if (s.kind === "redirect") {
        if (!press.origin) return refuse("invalid", `${flow}.${step} needs the board's address to return to`);
        for (const [k, t] of trips) if (Date.now() - t.at > REDIRECT_MS) trips.delete(k);
        const state = randomBytes(24).toString("base64url");
        const base = `${press.origin}/api/connections/setup/${encodeURIComponent(module)}`;
        const r = await m.workers.invoke(module, s.op, { ...input, state, return_url: `${base}/return/${state}` }, SETUP_MS);
        if (!("ok" in r)) return refuse(r.error === "no_handler" ? "not_found" : "refused", r.why);
        const to = RedirectTo.safeParse(r.value);
        if (!to.success) return refuse("refused", `${module} answered ${flow}.${step} with no https address to go to`);
        trips.set(state, { ws, module, flow, step, user: press.user, at: Date.now(), to: to.data });
        return { ok: true, value: { go: `/api/connections/setup/${encodeURIComponent(module)}/go/${state}` } };
      }
      // An action whose op names one of the module's write tools is the owner's press: one owner write, keyed by the press.
      const manifest = m.registry.modules.get(module)?.manifest;
      const action = manifest ? ownerAction(manifest, flow, step) : undefined;
      if (action && s.kind === "action") {
        const r = await writes.ownerWrite(ws, { ...action, args: { ...setupArgs(s.args, https), ...input }, user: press.user, key: `setup:${flow}:${step}:${press.request}` });
        if (r.kind === "ok" && s.remember) await remember(ws, module, s.remember, r.result, press.user);
        if (r.kind === "ok" && s.forget) await forgetSecrets(ws, module, s.forget);
        const unsaved = r.kind === "ok" ? unsavedOf(r.result) : undefined;
        return r.kind === "ok" ? { ok: true, value: r.result, ...(unsaved ? { unsaved } : {}) } : r.kind === "refused" ? refuse(r.code, r.why) : refuse(r.kind === "failed" ? "failed" : "unknown", r.kind === "failed" ? r.error : "the press may or may not have reached the vendor: check before pressing again");
      }
      // A pasted value is the kernel's alone: it never reaches module code, whatever the step declares.
      if (s.kind !== "paste") {
        if (s.kind === "wait" || !s.op) return refuse("invalid", `${flow}.${step} has nothing to run here`);
        const r = await m.workers.invoke(module, s.op, input, SETUP_MS);
        if ("ok" in r && s.kind === "action" && s.remember) await remember(ws, module, s.remember, r.value, press.user);
        if ("ok" in r && s.kind === "action" && s.forget) await forgetSecrets(ws, module, s.forget);
        const unsaved = "ok" in r ? unsavedOf(r.value) : undefined;
        return "ok" in r ? { ok: true, value: r.value, ...(unsaved ? { unsaved } : {}) } : refuse(r.error === "no_handler" ? "not_found" : "refused", r.why);
      }
      if (!s.secret) return refuse("invalid", `${flow}.${step} names no secret to store`);
      const value = typeof input.value === "string" ? input.value : "";
      if (!value) return refuse("invalid", `paste the ${s.secret} as value`);
      const saved = await m.secrets.ownerSave(module, s.secret, value);
      return "kind" in saved ? saved : { ok: true, value: { saved: s.secret } };
    },
  };
}
