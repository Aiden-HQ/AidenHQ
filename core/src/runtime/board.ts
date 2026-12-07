import { createHash } from "node:crypto";
import { z } from "zod";
import {
  allowedKeysOf,
  appAccessRoutes,
  appsOwnerTools,
  listed,
  declaredPages,
  type AnyRoute,
  boardRoutes,
  buildIdOf,
  buildKit,
  connectionRoutes,
  connectionStatusPort,
  moduleRoutes,
  mountBoard,
  ownerMcp,
  pageRoutes,
  pushRoutes,
  reachRoutes,
  PROVIDER_CONNECTIONS,
  sseRoutes,
  startHub,
  startSearchIndexer,
  type ConnectionDecl,
  type AppSessionsPort,
  type McpPorts,
  type ModelsPort,
  type PageDecl,
  type PagesPort,
  type ProviderInfo,
  type ProviderSignin,
  type SearchPorts,
  type SecretsPort,
  type SetupPort,
  type SourcesPort,
  type StreamBus,
  type WhyHit,
} from "../board/index.ts";
import type { Http, HttpOptions } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import { refuse, type Actor, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { createStream } from "../loop/index.ts";
import { whyNot, type WhyNot } from "../sources/index.ts";
import type { Connection, Manifest } from "@aidenhq/core-sdk";
import { ADDED_MODULE, KERNEL_DIGEST, KIT_KINDS, kitFiles, libraryListings, ownerAction, resolveRoute, savedMarketplaces, seedKernelModule, signinOrigin, type FetchOpts, type ModuleHost, type Registry } from "../modhost/index.ts";
import { APP_BOUNDS, MODULE_BOUNDS, ownRepo, proposalRefusal, type AppCode, type OwnerTickets } from "../sandbox/index.ts";
import { EMBEDDING_MODEL, type Models } from "../models/index.ts";
import type { Settings, SettingsPorts, SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { todayPort } from "./today.ts";
import { resync as resyncSubscription, runAfterSetup, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";

/** The update loop as the Board asks it (lifecycle `ownerUpdates`). */
export type OwnerUpdates = { updateNow(): Promise<string>; retryRefused(manifestSha256?: string): Promise<string>; refused(): Promise<{ release: string; manifestSha256: string; reason: string; at: Date } | undefined>; status(): Promise<{ running: string | null; available: { release: string; notes: string[] } | null; phase: string; settled: boolean; error: string | null }> };

export type BoardOpts = {
  // The one workspace this Board serves (the module host's, when one runs).
  ws: WorkspaceId;
  // The kernel's one listener, which the Board shares with 3a's sign-in routes.
  listen: HttpOptions;
  // The board's public origin; absent, the listener's own.
  origin?: string;
  // The loop's live-text bus (`createLoop().stream`); absent, a task's stream carries only its journaled replies.
  stream?: StreamBus;
  // The model providers' labels and terms, in the order shown, and their plan sign-in.
  providers?: ProviderInfo[];
  // Built on the kernel's store once it opens.
  provider?: (store: Store) => ProviderSignin;
  // Agents › Modules and the Library: where fetched modules land and how git fetches them.
  library?: { root: string; fetch: FetchOpts };
  // Task search's embeddings (`models.embed`; absent, search is keyword-only) and, with `models`, its summaries (setting `search_summaries`).
  search?: { model?: string; embed?: SearchPorts["embed"]; models?: Models; ready?: SearchPorts["ready"] };
  // The models' catalog (`models.catalog`) for the role picker; absent, its route refuses `not_wired`.
  models?: ModelsPort;
  pingMs?: number;
  // More routes on the Board's gate (first run, today), beside sign-in's and the live streams.
  routes?: (p: Parts & { ws: WorkspaceId }) => AnyRoute[];
  // The update loop (Update now, Retry): absent, the owner's Update tool refuses `not_wired`.
  updates?: OwnerUpdates;
};

type Parts = {
  store: Store;
  identity: Identity;
  settings: Settings;
  view: SettingsView;
  writes: Writes;
  billing: SearchPorts["billing"];
  work: WorkDeps;
  ports: SettingsPorts;
  secret(name: string): string;
  modules?: ModuleHost;
  // The vault holding `vapid.json` and the notice queue, for the devices card.
  vault?: { get(name: string): string | undefined; put(name: string, value: string): void };
  notices?: { test(module: string): Promise<{ sent: boolean; off?: true; reason?: string }> };
  // The source runner's resync (absent where no runner runs) and the consumer's replay; the rest of `SourcesPort` is built here from the store.
  sources?: { resync?: SourcesPort["resync"]; replay: (ws: WorkspaceId, subscription: string, position: bigint, by: Actor) => Promise<void | Refusal> };
  // The apps gate's app sessions, for the owner MCP's `app_session`.
  appSessions?: AppSessionsPort;
  // The instance repository's main, for the owner MCP's `build_guide`; absent without an instance repository.
  instanceBase?: () => Promise<string | null>;
  // A local module's files at the instance repository's main, with that commit; and the module put at a commit that landed
  // (its pinned source). Absent without an instance repository.
  instanceModule?: (name: string) => Promise<{ base: string; files: { path: string; mode?: string; data?: Buffer }[] } | Refusal>;
  pin?: (name: string, sha: string) => Promise<string | undefined>;
  // An app's code for the owner MCP's build handover: the app starter and an app's repository, and where the agents' repositories live.
  appCode?: AppCode;
  appTickets?: OwnerTickets;
  agentsOrgs?: () => string[];
};

// The model providers' connections belong to the kernel: their rows hang off a module row with no folder.
const PROVIDERS_MODULE = "models";
/** Reserves the providers' module and connection names; runs before any module loads, so none can take them. */
export const seedProviders = (store: Store, ws: WorkspaceId) => seedKernelModule(store, ws, PROVIDERS_MODULE, PROVIDER_CONNECTIONS);

// The secret an owner pastes for a connection: its header or path token, the credential a setup flow's paste step asks for.
const pastedSecret = (c: Connection): string | undefined => {
  const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : undefined;
  return typeof auth !== "object" ? undefined : "secret" in auth ? auth.secret : "path_token" in auth ? auth.path_token : undefined;
};

/**
 * What each module's manifest says of its connections and sign-ins. The route is the one for the board's own address;
 * 3a's sign-in decides each attempt's own route from the request it starts with. A connection needs a person when it has a
 * sign-in or a setup flow that pastes its credential, or when the owner added it; every other one (a module's own worker, a
 * token the kernel holds) is `internal`: no tile while it works, and one when it has a problem.
 */
export function declsOf(modules: Iterable<{ name: string; manifest: Manifest }>, board: URL | undefined): ConnectionDecl[] {
  const mods = [...modules];
  return mods.flatMap((m) =>
    Object.entries(m.manifest.connections ?? {}).map(([name, c]): ConnectionDecl => {
      const added = m.name === ADDED_MODULE;
      // A pairing step waits on the connection it names in `pending_on`, else on the attesting one; its pairing is read from the attesting one.
      const pending = (m.manifest.setup_flows ?? []).flatMap((f) => f.steps).find((x) => x.pairs !== undefined && (x.pending_on ?? x.pairs) === name);
      const base = { name, module: m.name, title: c.title ?? m.manifest.title, kind: "connection" as const, ...(pending?.pairs ? { pairs: pending.pairs } : {}), ...(c.accounts === "many" ? { many: true } : {}), ...(added ? { added: true } : {}) };
      const s = (m.manifest.signins ?? []).find((x) => x.connection === name);
      if (!s) {
        const secret = pastedSecret(c);
        const flow = secret ? (m.manifest.setup_flows ?? []).find((f) => f.steps.some((x) => x.kind === "paste" && x.secret === secret)) : undefined;
        if (flow) return { ...base, ...(c.why ? { why: c.why } : {}), setup: { flow: flow.id, done: false } };
        return added ? base : { ...base, internal: true };
      }
      const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
      const adapter = c.transport.kind === "adapter";
      const oauth = typeof auth === "object" && "oauth" in auth ? auth.oauth : undefined;
      const redirect = s.route.https_only ? "https" : s.route.loopback_only ? "loopback" : oauth?.register === "dynamic" ? "register" : "preregistered";
      const route = resolveRoute({ redirect, ...(s.route.named_host ? { namedHost: true } : {}), ...(board ? { board } : {}), host: board?.host ?? "", signedBefore: false, ...(s.route.also_loopback ? { alsoLoopback: true } : {}) });
      const mode = adapter ? "qr" : oauth?.device ? "device" : oauth ? "redirect" : "none";
      const optional = oauth?.scopes.optional ?? {};
      // Ticked to start: the module's recommended groups, and a group named for a loaded module that requires this one (github's `ci` while the ci module runs its runners).
      const wanted = (id: string) => oauth?.scopes.recommended?.includes(id) === true || mods.some((x) => x.name === id && x.manifest.requires?.includes(m.name) === true);
      const groups = Object.entries(optional).map(([id, scopes]) => ({ id, label: oauth?.scopes.labels?.[id] ?? id, scopes, on: wanted(id) }));
      return { ...base, why: s.missing, signin: { id: s.id, label: s.label, callbackPath: s.callback_path ?? `/${s.id}/callback`, mode, ...(s.phone ? { phone: true } : {}), ...(groups.length ? { groups } : {}), route } };
    }),
  );
}

// A module's setup flows (its manifest's `setup_flows`): a step that names an op runs it in the module's worker; a paste
// step without one stores its secret, checked as any pasted secret is.
const SETUP_MS = 30_000;
/** The scopes a module's sign-ins always ask for, one per line as code, for a step's `{scopes}` (a vendor's console wants them pasted). */
function scopesOf(manifest: Manifest | undefined): string {
  const asked = Object.values(manifest?.connections ?? {}).flatMap((c) => {
    const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : undefined;
    return typeof auth === "object" && "oauth" in auth ? (auth.oauth.scopes.always) : [];
  });
  return [...new Set(asked)].map((x) => `\`${x}\``).join("\n   ");
}
/** A module's setup flows with each step's `{scopes}` filled: what the Board's setup page and the chief of staff's chat read. */
export function setupFlows(m: ModuleHost, module: string): ReturnType<SetupPort["flows"]> {
  const loaded = m.registry.modules.get(module);
  return loaded?.manifest.setup_flows?.map((f) => ({ id: f.id, label: f.label, steps: f.steps.map((s) => ({ id: s.id, kind: s.kind, ...(s.title ? { title: s.title } : {}), ...(s.text ? { text: s.text.split("{scopes}").join(scopesOf(loaded.manifest)) } : {}), ...(s.pairs ? { pairs: s.pairs } : {}), ...(s.check ? { check: s.check } : {}), ...(s.ask ? { ask: s.ask } : {}), ...(s.secret ? { secret: s.secret } : {}), ...(s.kind === "paste" && s.secret && m.secretSaved(module, s.secret) ? { saved: true } : {}), ...(s.values ? { values: s.values } : {}) })) }));
}
/** An action's fixed arguments with `{signin_url}` filled: where a vendor that refuses an IP host sends the browser back (signinOrigin of the board's https address); an argument that names it is dropped when the board has no https address. */
export function setupArgs(args: Record<string, unknown> | undefined, https: URL | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args ?? {}).flatMap(([k, v]) => (v !== "{signin_url}" ? [[k, v]] : https ? [[k, signinOrigin(https)]] : [])));
}
function setupPort(m: ModuleHost, settings: Settings, writes: Pick<Writes, "ownerWrite">, https: URL | undefined): SetupPort {
  const module_ = (module: string) => m.registry.modules.get(module);
  const flowsOf = (module: string) => module_(module)?.manifest.setup_flows;
  return {
    flows: (_ws, module) => setupFlows(m, module),
    async run(ws, module, flow, step, input, press) {
      const s = flowsOf(module)?.find((f) => f.id === flow)?.steps.find((x) => x.id === step);
      if (!s) return refuse("not_found", `${module} has no setup step ${flow}.${step}`);
      // An action whose op names one of the module's write tools is the owner's press: one owner write, keyed by the press.
      const manifest = m.registry.modules.get(module)?.manifest;
      const action = manifest ? ownerAction(manifest, flow, step) : undefined;
      if (action) {
        const r = await writes.ownerWrite(ws, { ...action, args: { ...setupArgs(s.args, https), ...input }, user: press.user, key: `setup:${flow}:${step}:${press.request}` });
        return r.kind === "ok" ? { ok: true, value: r.result } : r.kind === "refused" ? refuse(r.code, r.why) : refuse(r.kind === "failed" ? "failed" : "unknown", r.kind === "failed" ? r.error : "the press may or may not have reached the vendor: check before pressing again");
      }
      // A pasted value is the kernel's alone: it never reaches module code, whatever the step declares.
      if (s.kind !== "paste") {
        if (!s.op) return refuse("invalid", `${flow}.${step} has nothing to run here`);
        const r = await m.workers.invoke(module, s.op, input, SETUP_MS);
        return "ok" in r ? { ok: true, value: r.value } : refuse(r.error === "no_handler" ? "not_found" : "refused", r.why);
      }
      if (!s.secret) return refuse("invalid", `${flow}.${step} names no secret to store`);
      const value = typeof input.value === "string" ? input.value : "";
      if (!value) return refuse("invalid", `paste the ${s.secret} as value`);
      const bad = await settings.checkSecret(ws, { module, name: s.secret, op: "set", value });
      if (bad) return bad;
      const saved = await m.saveSecret(module, s.secret, value);
      return "kind" in saved ? saved : { ok: true, value: { saved: s.secret } };
    },
  };
}

// A disposition as the Board's "why didn't it arrive" answers it: a scope's subject reads as its name, a subscription's as its id.
const whyHit = (r: WhyNot): WhyHit => ({
  outcome: r.outcome,
  at: r.at.toISOString(),
  scope: r.subject_kind === "source" ? r.subject : null,
  subscription: r.subject_kind === "subscription" ? r.subject.replace(/^subscription:/, "") : null,
  // Replay re-delivers one poisoned event; every other record is not replayable (a subscription behind retention is resynced).
  position: r.outcome === "poison" && r.position !== null ? r.position.toString() : null,
  detail: r.why,
  // A replay's own receipt is a settled record, never an action.
  resolved: r.resolved_at !== null || r.outcome === "replayed",
});

const ModRow = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), enabled: z.boolean(), state: z.enum(["loaded", "refused"]), why: z.string().nullable() });
const ConnRow = z.object({ name: z.string(), module: z.string(), status: z.enum(["connected", "needs_connect", "problem", "disabled"]), problem: z.string().nullable() });

// The owner MCP's modules and connections: the rows the loader and `reportStatus` keep, titled from the manifests, and the
// saved marketplaces' modules to browse (the Library's listing).
function mcpPorts(store: Store, m: ModuleHost | undefined, library: BoardOpts["library"], appSessions?: AppSessionsPort, updates?: BoardOpts["updates"]): McpPorts {
  return {
    ...(appSessions ? { appSessions } : {}),
    ...(updates ? { updater: { update: async (_ws, to, _by, manifestSha256) => (to === "main" ? { said: await updates.updateNow() } : { said: await updates.retryRefused(manifestSha256) }) } } : {}),
    modules: {
      async list(ws) {
        const { rows } = await store.pool.query("select name, tier, enabled, state, why from core.modules where workspace_id = $1 and digest <> $2 order by name", [ws, KERNEL_DIGEST]);
        return rows.map((raw) => {
          const r = ModRow.parse(raw);
          return { name: r.name, description: m?.registry.modules.get(r.name)?.manifest.description ?? "", tier: r.tier === "third-party" ? "third_party" : r.tier, enabled: r.enabled, state: r.enabled ? r.state : "off", ...(r.why ? { why: r.why } : {}) };
        });
      },
      ...(library ? { browse: async (ws: WorkspaceId) => (await libraryListings(store, ws, library.fetch)).listings } : {}),
    },
    connect: {
      async tiles(ws) {
        const { rows } = await store.pool.query("select name, module, status, problem from core.connections where workspace_id = $1 order by name", [ws]);
        const decls = new Map(m ? declsOf(m.registry.modules.values(), undefined).map((d) => [d.name, d]) : []);
        return rows.filter((raw) => { const r = ConnRow.parse(raw); return listed(decls.get(r.name), r.status); }).map((raw) => {
          const r = ConnRow.parse(raw);
          return { module: r.module, connection: r.name, title: m?.registry.modules.get(r.module)?.manifest.connections?.[r.name]?.title ?? m?.registry.modules.get(r.module)?.manifest.title ?? r.name, status: r.status, ...(r.problem ? { problem: r.problem } : {}) };
        });
      },
    },
  };
}

const Landed = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/) });
const AppPublished = z.object({ branch: z.string().optional(), number: z.number().optional(), url: z.string().optional(), note: z.string().optional() });
const TaskLineDecl = z.object({ id: z.string(), label: z.string(), connection: z.string(), tool: z.string() });
// What a task line's read answers: its words and how they read, or null for nothing to say.
const TaskLineAnswer = z.object({ text: z.string().max(500), tone: z.enum(["ok", "bad", "warn"]).optional() }).nullable();

/** The Board on the kernel's listener: its routes, sign-in, sessions, the owner MCP's OAuth server, the live streams, Connections, Modules, module pages and the owner MCP. */
export async function startBoard(http: Http, p: Parts, o: BoardOpts): Promise<{ close(): Promise<void> }> {
  const { store, settings } = p;
  const origin = o.origin ?? http.url;
  const https = origin.startsWith("https:") ? new URL(origin) : undefined;
  const hub = startHub(store, o.pingMs === undefined ? {} : { pingMs: o.pingMs });
  const search: SearchPorts = {
    model: o.search?.model ?? EMBEDDING_MODEL,
    ...(o.search?.embed ? { embed: o.search.embed } : {}),
    ...(o.search?.ready ? { ready: o.search.ready } : {}),
    ...(o.search?.models ? { summaries: { on: () => p.view.get(o.ws, "search_summaries") === "on", models: o.search.models } } : {}),
    billing: p.billing,
  };
  const indexer = startSearchIndexer(store, search);
  const m = p.modules;
  // The pages of the modules running now: a module turned off leaves the registry, and its pages with it.
  const pages: PagesPort = m
    ? {
        pages: () => declaredPages(m.registry.modules.values()),
        invoke: (module, op, input, ms) => m.workers.invoke(module, op, input, ms),
        read: (connection, tool, args) => m.readOwner({ connection, tool, args }),
        registerOpNamespace: (prefix, schema) => m.registerOpNamespace(prefix, schema),
      }
    : {
        pages: () => [],
        invoke: async () => ({ error: "refused", why: "no module host runs in this build" }),
        read: async () => ({ kind: "refused", code: "not_wired", why: "no module host runs in this build" }),
      };
  const pageOf = (ws: WorkspaceId, id: string): PageDecl | undefined => pages.pages(ws).find((x) => x.id === id);
  // A module's JSON-map secret, in this workspace's vault; the page route has checked an entry before it is stored.
  const secrets: SecretsPort = m
    ? {
        keys: async (ws, module, secret) => (ws === m.registry.ws ? m.secretMaps.keys(module, secret) : []),
        put: async (ws, module, secret, key, entry) => {
          if (ws !== m.registry.ws) return refuse("not_found", "no such workspace");
          m.secretMaps.put(module, secret, key, entry);
          return { ok: true };
        },
      }
    : { keys: async () => [], put: async () => refuse("not_wired", "no module host runs in this build") };
  const routes = [
    ...boardRoutes({
      store,
      settings,
      writes: p.writes,
      work: p.work,
      ports: {
        search,
        // Home's Today card: the owner's calendar from the module that declares `board.reads` `calendar_today`.
        ...(m ? { today: todayPort(store, m) } : {}),
        // Reach is set by a connected owner channel: a loaded module's connection that declares `channel`.
        status: connectionStatusPort(store, settings, { reach: () => (m ? [...m.registry.modules.values()].flatMap((x) => Object.entries(x.manifest.connections ?? {}).flatMap(([n, c]) => (c.channel ? [n] : []))) : []) }),
        afterSetup: {
          async runAfterSetup(tx, ws) {
            await runAfterSetup({ ...p.work, tx, ws });
          },
        },
        // Each module's `board.task_lines` read adds a line to a task's detail; one that fails or has nothing to say is left out.
        ...(m
          ? {
              taskLines: {
                async lines(ws: WorkspaceId, task: number) {
                  if (ws !== m.registry.ws) return [];
                  const { rows } = await store.pool.query("select contributor, entry from core.module_contributions where workspace_id = $1 and point = 'board.task_lines' order by contributor, id", [ws]);
                  const out: { id: string; label: string; text: string; tone?: "ok" | "bad" | "warn" }[] = [];
                  for (const r of rows) {
                    const e = TaskLineDecl.safeParse(r.entry);
                    // The read is the contributing module's own, and a read tool of that connection.
                    if (!e.success || !m.registry.modules.get(String(r.contributor))?.manifest.connections?.[e.data.connection]?.tools?.read?.includes(e.data.tool)) continue;
                    const got = await m.readOwner({ connection: e.data.connection, tool: e.data.tool, args: { task } }).catch((err: unknown) => ({ kind: "failed" as const, error: String(err) }));
                    if (got.kind !== "ok") {
                      console.error(`board: ${String(r.contributor)}'s task line ${e.data.id} failed`, got.kind === "failed" ? got.error : got.kind);
                      continue;
                    }
                    const line = TaskLineAnswer.safeParse(got.result);
                    if (line.success && line.data) out.push({ id: `${String(r.contributor)}.${e.data.id}`, label: e.data.label, text: line.data.text, ...(line.data.tone ? { tone: line.data.tone } : {}) });
                  }
                  return out;
                },
              },
            }
          : {}),
        pages: {
          keysOf(ws, id) {
            const page = pageOf(ws, id);
            return page ? allowedKeysOf(page, settings.catalog(ws), p.ports.modules(ws)) : undefined;
          },
        },
        sources: {
          resync: p.sources?.resync ?? (async () => refuse("not_wired", "this kernel runs no source runner")),
          whyNot: async (tx, ws, q, o) => (await whyNot(tx, ws, q, o)).map(whyHit),
          resyncSubscription: async (tx, ws, subscription, by) => (await resyncSubscription({ ...p.work, tx, ws }, subscription, by)) ?? undefined,
          replay: p.sources?.replay ?? (async () => refuse("not_wired", "no consumer runs in this build")),
        },
        ...(m ? { modules: { registry: (ws: WorkspaceId) => (ws === m.registry.ws ? m.registry : undefined) }, skills: { list: (ws: WorkspaceId) => (ws === m.registry.ws ? [...m.skills().entries()].map(([id, s]) => ({ id, summary: s.summary })).sort((a, b) => a.id.localeCompare(b.id)) : []) } } : {}),
        ...(o.models ? { models: o.models } : {}),
        // The Settings page's Retry: the refused update itself, and the loop's re-run of it as the owner's request.
        ...(o.updates
          ? {
              updates: {
                refused: async () => {
                  const r = await o.updates!.refused();
                  return r ? { release: r.release, manifestSha256: r.manifestSha256, reason: r.reason, at: r.at.toISOString() } : undefined;
                },
                retry: (manifestSha256: string) => o.updates!.retryRefused(manifestSha256),
                status: () => o.updates!.status(),
                updateNow: () => o.updates!.updateNow(),
              },
            }
          : {}),
      },
    }),
    ...sseRoutes(store, hub, o.stream ?? createStream(), p.identity),
    ...pageRoutes({ store, pages, settings, modules: p.ports.modules, writes: p.writes, secrets }),
    ...appAccessRoutes({ store, origin: () => origin }),
    ...pushRoutes({ store, devices: p.identity, ...(p.vault ? { vault: p.vault } : {}), ...(p.notices ? { notices: p.notices } : {}) }),
    ...reachRoutes({
      store,
      pages,
      settings,
      secrets,
      status: async (ws, module, view, agent) => (m && ws === m.registry.ws ? m.agentStatus(module, view, agent) : undefined),
      // A module that offers reach and whose channel connection is connected: its bot takes messages naming any teammate.
      async bot(ws) {
        if (!m || ws !== m.registry.ws) return false;
        const { rows } = await store.pool.query("select distinct contributor from core.module_contributions where workspace_id = $1 and point = 'board.reach'", [ws]);
        const channels = rows.flatMap((r) => Object.entries(m.registry.modules.get(String(r.contributor))?.manifest.connections ?? {}).flatMap(([name, c]) => (c.channel ? [name] : [])));
        if (!channels.length) return false;
        return (await store.pool.query("select 1 from core.connections where workspace_id = $1 and name = any($2::text[]) and status = 'connected'", [ws, channels])).rowCount !== 0;
      },
    }),
    ...connectionRoutes({
      store,
      settings,
      ...(m ? { signin: m.signin, pairing: m.pairing } : {}),
      connections: { decls: () => (m ? declsOf(m.registry.modules.values(), https) : []), organisations: () => m?.organisations() ?? [] },
      providers: o.providers ?? [],
      ...(o.provider ? { provider: o.provider(store) } : {}),
      ...(m ? { added: m.added, setup: setupPort(m, settings, p.writes, https), secrets: { save: (_ws, module, secret, value) => m.saveSecret(module, secret, value) } } : {}),
    }),
    ...(o.routes ? o.routes({ ...p, ws: o.ws }) : []),
    ...(m && o.library ? moduleRoutes({ store, settings, modules: { registry: () => m.registry, marketplaces: (ws) => savedMarketplaces(store, ws), advisories: async () => { const got = await m.readOwner({ connection: "library_hub", tool: "advisories", args: {} }); return got.kind === "ok" ? got.result : []; } }, fetch: o.library.fetch, root: o.library.root }) : []),
  ];
  const mcp = ownerMcp({ store, routes, origin: () => origin, settings, ports: mcpPorts(store, m, o.library, p.appSessions, o.updates) });
  // The apps tools: their text is the apps platform's own files (its folder, wherever the loader found it), the base the instance's main.
  for (const t of appsOwnerTools({
    dir: () => m?.registry.modules.get("apps-platform")?.dir,
    ...(p.instanceBase ? { base: p.instanceBase } : {}),
    ...(m
      ? {
          // Only the apps platform's own `apps` connection: another module that claims the name never gets these calls.
          tool: async (ws, user, c) =>
            ws !== m.registry.ws ? { kind: "refused" as const, code: "not_found", why: "no such workspace" }
            : m.registry.ownerOf("apps")?.name !== "apps-platform" ? { kind: "refused" as const, code: "not_wired", why: "the apps platform is not running" }
            : c.key ? p.writes.ownerWrite(ws, { connection: "apps", tool: c.tool, args: c.args, user, key: c.key })
            : m.readOwner({ connection: "apps", tool: c.tool, args: c.args }),
        }
      : {}),
  }))
    mcp.registerOwnerTool(t);
  // The build handover: the owner's Claude downloads a kit (or a local module's files), edits it and proposes it back as the owner's own
  // `code.propose_module` write. The kits are the library hub's, the local module's files the loaded folder.
  // The owner's own writes, one action each: a refusal or failure is the owner's Claude's to read and fix.
  const owned = async (ws: WorkspaceId, user: UserId, w: { connection: string; tool: string; args: unknown; key: string }): Promise<{ result: unknown } | Refusal> => {
    const r = await p.writes.ownerWrite(ws, { ...w, user });
    if (r.kind === "refused") return refuse(r.code, r.why);
    if (r.kind === "failed") return refuse("tool_failed", r.error.slice(0, 300));
    if (r.kind === "unknown") return refuse("delivery_unknown", `${w.connection} ${w.tool} may or may not have been done: propose again`);
    return { result: r.result };
  };
  // An app's code (propose_module's `app/` folder) to the app's own repository: created when the app is new, then the change set as a pull request.
  const publishAppCode = async (ws: WorkspaceId, user: UserId, prop: { name: string; base: string; files: Record<string, string>; plan: string }, sent: { base: string; files: Record<string, string> }) => {
    const repo = ownRepo(prop.files["manifest.yaml"]);
    if (!repo) return refuse("bad_proposal", "app/: the module's apps entry names the repository its code goes to (own_repo: <org>/<name>)");
    if (!p.appCode || !p.appTickets) return refuse("no_app_code", "app code can't be proposed on this instance (no GitHub code host)");
    // Where the code may go is settled before anything is made there.
    const where = p.appCode.destination(repo);
    if (where) return where;
    const set = await p.appCode.changes(repo, sent.base, sent.files);
    if ("kind" in set) return set;
    const hash = createHash("sha256").update(JSON.stringify([prop.name, prop.base, prop.plan, Object.entries(prop.files).sort(([a], [b]) => (a < b ? -1 : 1)), sent.base, Object.entries(sent.files).sort(([a], [b]) => (a < b ? -1 : 1))])).digest("hex");
    // A new app's repository: private, with a README, opted in to deleting merged branches (the fleet's own). One that exists is left as it is.
    if (set.seed && !(await p.appCode.head(repo))) {
      const made = await owned(ws, user, { connection: "github", tool: "repo_create", args: { repo }, key: `mcp:repo_create:${hash}` });
      if ("kind" in made) return made;
      // ignore: the branch sweep's opt-in is best effort; the repository stands without it
      await owned(ws, user, { connection: "github", tool: "repo_settings", args: { repo }, key: `mcp:repo_settings:${hash}` });
    }
    const args = {
      repo,
      branch: `build/${hash.slice(0, 12)}`,
      title: `feat: ${prop.name} app`,
      body: `The app's code, proposed by the owner's own Claude (propose_module) with the module ${prop.name}.\n\n${prop.plan.slice(0, 6000)}`,
      files: set.files.map(([path, text]) => ({ path, text })),
      ...(set.delete.length ? { delete: set.delete } : {}),
      ...(set.seed ? { seed: set.seed } : { base: sent.base }),
    };
    // Each attempt is its own write (every step of it can be asked again), so a lost answer never leaves a retry stuck on it.
    p.appTickets.issue(args);
    const done = await owned(ws, user, { connection: "code", tool: "publish_app", args, key: `mcp:publish_app:${hash}:${crypto.randomUUID()}` });
    if ("kind" in done) return done;
    const out = AppPublished.safeParse(done.result);
    return out.success ? { repo, ...out.data } : { repo };
  };
  const kit = buildKit({
    kit: (kind, name) => {
      const dir = m?.registry.modules.get("library-hub")?.dir;
      const k = KIT_KINDS.find((x) => x === kind);
      const org = p.agentsOrgs?.()[0];
      return dir && k ? kitFiles(dir, k, name, org ? { org } : {}) : { refused: "this instance has no build kits (the library-hub module is off)" };
    },
    ...(p.appCode ? { app: { start: p.appCode.start, ownRepo, bounds: APP_BOUNDS } } : {}),
    kinds: KIT_KINDS,
    bounds: MODULE_BOUNDS,
    existing: async (name) => (p.instanceModule ? p.instanceModule(name) : refuse("no_instance_repo", "this install has no instance repository")),
    propose: async (ws, user, whole) => {
      const { app: appCodeSent, ...a } = whole;
      // The module is checked, and its base still the instance's main, before the app's code is sent anywhere.
      const bad = proposalRefusal(a);
      if (bad) return bad;
      if (appCodeSent && (await p.instanceBase?.().catch(() => null)) !== a.base) return refuse("base_moved", `the instance's main is not ${a.base.slice(0, 12)}: download the kit again and propose on the new base`);
      // The app's code first: its repository exists and holds its pull request before the module that names it is pinned.
      const app = appCodeSent ? await publishAppCode(ws, user, whole, appCodeSent) : undefined;
      if (app && "kind" in app) return app;
      const key = createHash("sha256").update(JSON.stringify([a.name, a.base, a.files, a.plan])).digest("hex");
      const r = await p.writes.ownerWrite(ws, { connection: "code", tool: "propose_module", args: a, user, key: `mcp:propose_module:${key}` });
      if (r.kind === "refused") return refuse(r.code, r.why);
      if (r.kind === "failed") return refuse("tool_failed", r.error.slice(0, 300));
      if (r.kind === "unknown") return refuse("delivery_unknown", "the instance repository may or may not hold the proposal: propose again");
      const landed = Landed.safeParse(r.result);
      if (!landed.success) return refuse("tool_failed", "the proposal landed but the write named no commit");
      // The module runs once pinned at the commit that landed (the owner's own save of the module's source), and only while that
      // commit is still the instance's main: a retry of an older proposal must not put the module back.
      const tip = await p.instanceBase?.().catch(() => null);
      const notActivated = !p.pin
        ? "this install pins no local modules"
        : tip !== landed.data.commit
          ? "the instance repository's main is not this proposal's commit (it moved on, or could not be read): propose again on its new base"
          : await p.pin(a.name, landed.data.commit).catch((e: unknown) => (e instanceof Error ? e.message.slice(0, 300) : "the pin failed"));
      return { commit: landed.data.commit, ...(notActivated ? { notActivated } : {}), ...(app ? { app } : {}) };
    },
    stillOwner: async (ws, user) => (await store.pool.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null", [ws, user])).rowCount === 1,
  });
  for (const t of kit.tools) mcp.registerOwnerTool(t);
  mountBoard(http, { store, identity: p.identity, writes: p.writes, ws: o.ws, settingOf: (ws, k) => p.view.get(ws, k), catalog: (ws) => settings.catalog(ws), login: (tx, ws) => settings.login(tx, ws), secret: p.secret, origin, routes: [...routes, ...mcp.routes, ...kit.routes], build: buildIdOf(o.listen.webDir) });
  return {
    async close() {
      await hub.close();
      await indexer.close();
    },
  };
}
