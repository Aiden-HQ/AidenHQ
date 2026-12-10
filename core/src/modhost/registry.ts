import { parseManifest, toolsOf, withLegacyLocalHeader, type Connection, type Manifest, type Tier } from "@aidenhq/core-sdk";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { Kind, OperationTypeNode, parse, type DefinitionNode } from "graphql";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { buildModule } from "./bundle.ts";
import type { LoadedModule } from "./module.ts";

export type { LoadedModule } from "./module.ts";
import { writeApps } from "./apps.ts";
import { loadDeclarations, Refused as DeclRefused, refreshRecipes, retractDeclarations, seedGrants, settleContributions, uncoveredRequiredConnection, type DeclOpts } from "./declarations.ts";
import { GIB, type Sandbox } from "./sandbox.ts";
import { reportModuleStatus, reportStatus } from "./status.ts";
import { errText } from "../kinds/index.ts";
import { dropParked, parkSubscriptions } from "../work/index.ts";

export type Registry = {
  ws: WorkspaceId;
  modules: Map<string, LoadedModule>;
  refused: Map<string, string>;
  // Only a connection an official module declares `attests: true` can carry owner authority.
  attests(connection: string): boolean;
  ownerOf(connection: string): LoadedModule | undefined;
};
/** A module folder fetched at its pinned source (fetch.ts `pinnedRoots`), its manifest naming `name`; or why its source can't be had. */
export type PinnedDir = { name: string; tier: "local" | "third-party" } & ({ dir: string } | { refused: string; /** The source could not be reached or identified yet (a fetch failed, a setting is not loaded): the host tries the pin again, unlike a refusal about what the pin names. */ retry?: true });
export type ModuleDirs = { official: string; local?: string; thirdParty?: string[]; pinned?: PinnedDir[] };
export type Bundles = { lib: string; out: string; sdk: string; builder: string };
type Refused = { refused: string };

const TierName = z.enum(["official", "local", "third-party"]);
const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

/** Why an official module's name is refused when a local or third-party folder uses it too. */
export const reservedNameWhy = (name: string, tier: Tier, at: string) =>
  `${name} is an official module's name, and the ${tier} module at ${at} uses it too: official names are reserved, so rename that module`;

/** The local or third-party tier in a reserved-name refusal, if `why` is one: the install's own problem, never a product bug. */
export function reservedNameClaim(why: string): { tier: "local" | "third-party" } | undefined {
  const m = / is an official module's name, and the (local|third-party) module at /.exec(why);
  return m ? { tier: m[1] === "third-party" ? "third-party" : "local" } : undefined;
}

// A module's identity is its tree: every file's relative path and bytes, in the order a sorted walk of its folders
// visits them. The share export (share.ts) digests the files it sends the same way, so an installed share's digest is
// the one its owner previewed.
const bySegments = (a: string, b: string): number => {
  const x = a.split("/");
  const y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? "") < (y[i] ?? "") ? -1 : 1;
  return x.length - y.length;
};
// `bytes` may be read lazily, so a large folder is hashed one file at a time.
export function treeDigest(files: { path: string; bytes: Buffer | (() => Buffer) }[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => bySegments(a.path, b.path))) h.update(f.path).update("\0").update(typeof f.bytes === "function" ? f.bytes() : f.bytes).update("\0");
  return h.digest("hex");
}

// A link anywhere refuses the module, so nothing the loader reads afterwards can lead outside its folder.
function digestOf(dir: string): string | Refused {
  if (!lstatSync(dir).isDirectory()) return { refused: "the module root is not a plain folder" };
  const files: { path: string; bytes: Buffer }[] = [];
  const walk = (d: string): Refused | undefined => {
    for (const name of readdirSync(d)) {
      if (name === "node_modules") continue;
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) return { refused: `${relative(dir, p)} is a link: a module holds plain files only` };
      if (st.isDirectory()) {
        const bad = walk(p);
        if (bad) return bad;
      } else if (st.isFile()) files.push({ path: relative(dir, p), bytes: readFileSync(p) });
      else return { refused: `${relative(dir, p)} is not a plain file` };
    }
    return undefined;
  };
  return walk(dir) ?? treeDigest(files);
}

// Why a GraphQL document is not a read: every top-level definition must be a query operation or a fragment, never a
// mutation, subscription or type-system definition.
export function notReadOnly(doc: string): string | undefined {
  let definitions: readonly DefinitionNode[];
  try {
    definitions = parse(doc).definitions;
  } catch (err) {
    return `does not parse: ${errText(err)}`;
  }
  const read = (d: DefinitionNode) => (d.kind === Kind.OPERATION_DEFINITION && d.operation === OperationTypeNode.QUERY) || d.kind === Kind.FRAGMENT_DEFINITION;
  return definitions.every(read) ? undefined : "holds a mutation, subscription or type definition: writes go through a plan";
}

function graphqlOf(dir: string, m: Manifest): Map<string, string> | Refused {
  const out = new Map<string, string>();
  for (const post of m.http?.read_posts ?? []) {
    for (const name of post.graphql ?? []) {
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return { refused: `graphql document ${name}: use letters, digits, - and _` };
      const file = join(dir, "graphql", `${name}.graphql`);
      if (!existsSync(file)) return { refused: `graphql document ${name}: add graphql/${name}.graphql` };
      const doc = readFileSync(file, "utf8");
      const why = notReadOnly(doc);
      if (why) return { refused: `graphql document ${name} ${why}` };
      out.set(name, doc);
    }
  }
  return out;
}

// Official and local code is built in the kernel; third-party code is built inside its own sandbox (no network, its
// source read-only, one writable staging folder), so a build-time macro reaches nothing. A bundle is cached under the
// module's digest and the SDK and builder it was built with; only the kernel writes the cache.
/** Why module code of this tier may not run under this sandbox, if it may not: the loader's and a live publish's one rule. */
export function codeRefused(tier: Tier, sandbox: Sandbox | { unavailable: string }): string | undefined {
  if ("unavailable" in sandbox) return `sandbox unavailable: ${sandbox.unavailable}`;
  if (tier === "third-party" && !sandbox.untrustedOk) return "third-party module code runs only in the Linux sandbox";
  return undefined;
}

async function bundleOf(m: { name: string; tier: Tier; dir: string; digest: string; entry: string }, b: Bundles, sandbox: Sandbox | { unavailable: string }): Promise<string | Refused> {
  const refused = codeRefused(m.tier, sandbox);
  if (refused || "unavailable" in sandbox) return { refused: refused ?? "sandbox unavailable" };
  // The build policy is part of the key: a bundle built in the kernel never answers for one that must be built in the sandbox.
  const key = createHash("sha256").update(m.tier === "third-party" ? "sandboxed" : "kernel").update(m.digest).update(readFileSync(b.sdk)).update(readFileSync(b.builder)).digest("hex").slice(0, 24);
  const out = join(b.out, `${m.name}-${key}.js`);
  if (existsSync(out)) return out;
  mkdirSync(b.out, { recursive: true });
  const stage = mkdtempSync(join(b.out, `.stage-${m.name}-`));
  try {
    if (m.tier !== "third-party") {
      const r = await buildModule({ entry: m.entry, root: m.dir, sdk: b.sdk, out: join(stage, "bundle.js") });
      if (!r.ok) return { refused: `build failed: ${r.why}` };
    } else {
      const run = sandbox.spawnArgs({
        env: { HOME: "/tmp" },
        argv: ["/bun", "/k/bundle.ts", m.entry, "/src", "/k/sdk.js", "/out/bundle.js"],
        ro: [{ from: process.execPath, to: "/bun" }, { from: b.builder, to: "/k/bundle.ts" }, { from: b.sdk, to: "/k/sdk.js" }, { from: m.dir, to: "/src" }],
        rw: [{ from: stage, to: "/out" }],
        memoryBytes: 2 * GIB,
      });
      const r = spawnSync(run.argv[0] ?? "", run.argv.slice(1), { env: run.env, encoding: "utf8", timeout: 120_000 });
      if (r.status !== 0) return { refused: `build failed: ${(r.stderr || r.error?.message || `exit ${String(r.status)}`).trim().slice(0, 500)}` };
    }
    // The build's output is taken only as a plain file, never through a link it may have left.
    const built = join(stage, "bundle.js");
    if (!existsSync(built) || !lstatSync(built).isFile()) return { refused: "build failed: it produced no plain bundle file" };
    // Copied to a kernel-owned name (never inside the stage the build could write) and renamed into place, so a host sharing
    // this folder never reads a half-written bundle.
    const tmp = join(b.out, `.tmp-${randomUUID()}.js`);
    copyFileSync(built, tmp);
    renameSync(tmp, out);
    return out;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// Reads one module folder: its manifest at the tier the loader assigns, its digest, its queries and its bundle.
async function readModule(dir: string, tier: Tier, b: Bundles, sandbox: Sandbox | { unavailable: string }): Promise<LoadedModule | Refused> {
  const digest = digestOf(dir);
  if (typeof digest !== "string") return digest;
  const file = join(dir, "manifest.yaml");
  if (!existsSync(file)) return { refused: "no manifest.yaml" };
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { refused: `manifest.yaml is not YAML: ${errText(err)}` };
  }
  if (tier === "local") raw = withLegacyLocalHeader(raw);
  const p = parseManifest(raw, tier);
  if (!p.ok) return { refused: p.errors.join("; ") };
  const graphql = graphqlOf(dir, p.manifest);
  if ("refused" in graphql) return graphql;
  const base = { name: p.manifest.name, tier, dir, digest, manifest: p.manifest, graphql };
  if (!p.manifest.worker) return base;
  const bundle = await bundleOf({ name: base.name, tier, dir, digest, entry: p.manifest.worker.entry }, b, sandbox);
  return typeof bundle === "string" ? { ...base, bundle } : bundle;
}

function folders(dirs: ModuleDirs): { dir: string; tier: Tier; pin?: string; refused?: string }[] {
  // Entries are read without following links: a link (even a broken one) is refused on its own, never aborting the rest.
  const children = (root: string | undefined) =>
    root && existsSync(root)
      ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => join(root, e.name)).sort()
      : [];
  return [
    ...children(dirs.official).map((dir) => ({ dir, tier: "official" as const })),
    // A pinned source (or why it can't be had) claims its name before any unpinned folder of the same name.
    ...(dirs.pinned ?? []).map((p) => ("refused" in p ? { dir: "", tier: p.tier, pin: p.name, refused: p.refused } : { dir: p.dir, tier: p.tier, pin: p.name })),
    ...children(dirs.local).map((dir) => ({ dir, tier: "local" as const })),
    ...(dirs.thirdParty ?? []).map((dir) => ({ dir, tier: "third-party" as const })),
  ];
}

// A worker connection is served by the module's own code: declared without a worker, it stays visibly unavailable.
const transportStatus = (m: LoadedModule, t: Connection): { status: "connected" | "needs_connect" | "problem"; problem: string | null } => {
  if (t.transport.kind === "worker") return m.manifest.worker ? { status: "connected", problem: null } : { status: "problem", problem: `module ${m.name} has no worker yet: these tools are not implemented` };
  if ((t.transport.kind === "mcp" || t.transport.kind === "http") && t.transport.auth === "none") return { status: "connected", problem: null };
  // A secret map's entries are the accounts, held in the vault already: there is nothing to connect.
  if ((t.transport.kind === "mcp" || t.transport.kind === "http") && typeof t.transport.auth === "object" && "secret_map" in t.transport.auth) return { status: "connected", problem: null };
  return { status: "needs_connect", problem: null };
};

// One transaction per module revision: every check first (a connection, agent, setting, label or contribution another
// module owns refuses it), then this revision's module, connection, tool and declaration rows, then the retraction of
// what it no longer declares and every module agent's grants seeded again. A refusal rolls the whole revision back, so
// the previous revision stays whole.
class Taken extends Error {
  constructor(connection: string) {
    super(`connection ${connection} belongs to another module`);
  }
}

/** The loader's options: `all` is every module read for this load, `admitted` those already admitted (see `Load`). */
type PublishOpts = DeclOpts & { all: ReadonlyMap<string, LoadedModule>; admitted: ReadonlyMap<string, LoadedModule>; settled: boolean };

export async function publishModule(store: Store, ws: WorkspaceId, m: LoadedModule, o: PublishOpts): Promise<{ ok: true } | Refused> {
  try {
    return await publishTx(store, ws, m, o);
  } catch (err) {
    if (err instanceof Taken || err instanceof DeclRefused) return { refused: err.message };
    throw err;
  }
}

// `core` (settings, settings/executor.ts), `code` (the coding tools, sandbox/session.ts) and `web` (search and page reads,
// loop/web.ts) are served by the core.
const BUILT_IN_CONNECTIONS = new Set(["core", "code", "web"]);

// Revisions of one workspace publish one at a time: each seeds every module agent's grants.
export const lockDeclarations = (tx: Tx, ws: WorkspaceId) => tx.query("select pg_advisory_xact_lock(hashtext('core.declarations:' || $1))", [ws]);

function publishTx(store: Store, ws: WorkspaceId, m: LoadedModule, o: PublishOpts): Promise<{ ok: true } | Refused> {
  return store.tx(async (tx) => {
    await lockDeclarations(tx, ws);
    // In name order, the order `reportModuleStatus` locks a module's rows in.
    const declared = Object.entries(m.manifest.connections ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const names = declared.map(([n]) => n);
    // The core's own connections (settings changes, the coding tools): no module publishes tools under their names.
    const builtIn = names.find((n) => BUILT_IN_CONNECTIONS.has(n));
    if (builtIn) return { refused: `connection ${builtIn} is the core's own` };
    const taken = await tx.query("select name, module from core.connections where workspace_id = $1 and name = any($2) and module <> $3", [ws, names, m.name]);
    if (taken.rows[0]) return { refused: `connection ${String(taken.rows[0].name)} belongs to module ${String(taken.rows[0].module)}` };
    await upsertModule(tx, ws, m.name, { tier: m.tier, version: m.manifest.version, digest: m.digest, why: null, services: m.manifest.services ?? {} });
    if (m.manifest.publish_scope) await tx.query("insert into core.publish_scopes (workspace_id, module, holder_tool) values ($1, $2, $3) on conflict do nothing", [ws, m.name, m.manifest.publish_scope.holder_tool]);
    // Every row this revision may report on is locked before the first status event takes the event head.
    await tx.query(`select 1 from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [ws, names]);
    for (const [name, c] of declared) {
      // Ownership is the upsert's own condition, so a racing publisher of the same name loses here, not silently.
      // A problem the loader set (a refusal, hanging) clears with a good revision, and one this revision has replaces
      // the state; an owner's `disabled` stays.
      const state = transportStatus(m, c);
      const up = await tx.query(
        `insert into core.connections (workspace_id, name, module, transport, status, problem, optional) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (workspace_id, name) do update set transport = excluded.transport, optional = excluded.optional
         where core.connections.module = excluded.module
         returning (xmax = 0) as created, status`,
        [ws, name, m.name, JSON.stringify(c.transport), state.status, state.problem, c.optional === true],
      );
      if (!up.rowCount) throw new Taken(name);
      // A problem the loader set (a refusal, hanging) clears with this revision's own status; one this revision has
      // reports it, and an owner's `disabled` stays (reportStatus keeps it).
      if (up.rows[0]?.status === "problem" || (state.status === "problem" && up.rows[0]?.created !== true)) await reportStatus(tx, ws, name, state.status === "problem" ? { status: "problem", problem: state.problem ?? "it failed its last check" } : { status: state.status });
      // A connection (re)created here starts ungranted: grants left from a module that gave the name up never carry over.
      if (up.rows[0]?.created === true) {
        await tx.query("delete from core.grants where workspace_id = $1 and connection = $2", [ws, name]);
        await tx.query("delete from core.grant_seeds where workspace_id = $1 and connection = $2", [ws, name]);
      }
      const tools = toolsOf(c);
      for (const t of tools) await upsertTool(tx, ws, name, c, t);
      await tx.query("delete from core.tools where workspace_id = $1 and connection = $2 and not (tool = any($3))", [ws, name, tools.map((t) => t.tool)]);
    }
    const stale = await tx.query("delete from core.connections where workspace_id = $1 and module = $2 and not (name = any($3)) returning name", [ws, m.name, names]);
    if (stale.rows.length) await tx.query("delete from core.tools where workspace_id = $1 and connection = any($2)", [ws, stale.rows.map((r) => String(r.name))]);
    await loadDeclarations({ tx, ws, all: new Map([...o.all, [m.name, m]]), admitted: new Map([...o.admitted, [m.name, m]]), settled: o.settled }, m, o);
    // Its holders granted before the rule was first recorded (later grants are remembered as they are made).
    if (m.manifest.publish_scope) {
      await tx.query(
        "insert into core.publish_scope_holders (workspace_id, holder_tool, agent_id) select workspace_id, connection || '.' || tool, agent_id from core.grants where workspace_id = $1 and connection || '.' || tool = $2 on conflict do nothing",
        [ws, m.manifest.publish_scope.holder_tool],
      );
    }
    const appTaken = await writeApps(tx, ws, m);
    if (appTaken) throw new DeclRefused(appTaken);
    return { ok: true };
  });
}

// One declared tool's row: its access, signing, review, send declaration and whether its results are fenced. The
// description, input schema and drift are the catalog's (tools.ts), which a reload leaves as they are.
async function upsertTool(tx: Tx, ws: WorkspaceId, connection: string, c: Connection, t: ReturnType<typeof toolsOf>[number]) {
  // A `${settings.x}` review resolves through live settings (phase 5); until then it is the strictest, never weaker.
  const review = t.review === "none" ? "none" : t.review === "ai" ? "ai" : "owner";
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, signs, review, sends, fenced, owner_actions) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, signs = excluded.signs, review = excluded.review, sends = excluded.sends, fenced = excluded.fenced, owner_actions = excluded.owner_actions`,
    [ws, connection, t.tool, t.access, t.signs, review, Object.hasOwn(c.sends, t.tool) ? JSON.stringify(c.sends[t.tool]) : null, c.returns === "untrusted", JSON.stringify(c.tools.owner_actions?.[t.tool] ?? [])],
  );
}

async function upsertModule(tx: Tx, ws: WorkspaceId, name: string, r: { tier: Tier; version: string | null; digest: string; why: string | null; services: Record<string, unknown> }) {
  await tx.query(
    `insert into core.modules (workspace_id, name, tier, version, digest, state, why, services) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, name) do update set tier = excluded.tier, version = excluded.version, digest = excluded.digest, state = excluded.state, why = excluded.why,
       services = excluded.services, loaded_at = now()`,
    [ws, name, r.tier, r.version, r.digest, r.why === null ? "loaded" : "refused", r.why, JSON.stringify(r.services)],
  );
}

// A refused module keeps its row with the reason; its connections show the problem (an owner's `disabled` stays) and
// its tools are retracted, so nothing still recorded reaches a module that no longer runs. A good revision writes them
// again. The others load on. Its apps stay enabled rows: every app path also requires the module loaded, so a refused module's
// apps read as unavailable (app_list names them), while only the module leaving or a revision dropping an app disables it.
export async function refuseModule(store: Store, ws: WorkspaceId, name: string, tier: Tier, why: string, digest = "") {
  await store.tx(async (tx) => {
    await upsertModule(tx, ws, name, { tier, version: null, digest, why, services: {} });
    await reportModuleStatus(tx, ws, name, { status: "problem", problem: `module refused: ${why}` });
    await tx.query("delete from core.tools t using core.connections c where c.workspace_id = $1 and c.module = $2 and t.workspace_id = c.workspace_id and t.connection = c.name", [ws, name]);
    // Its subscriptions go with its declarations; where they stood is kept, so what was logged meanwhile is delivered when it loads.
    await parkSubscriptions(tx, ws, name);
    await retractDeclarations(tx, ws, name);
  });
}

// The order modules publish in: a module after the ones it names (requires, a routine's or manager's agent, a grant's
// connection, a contribution's point), names in order otherwise; a cycle falls back to name order.
const TIER_RANK: Record<Tier, number> = { official: 0, local: 1, "third-party": 2 };

export function publishOrder(mods: LoadedModule[]): LoadedModule[] {
  const owner = new Map<string, string>();
  for (const m of mods) {
    for (const k of Object.keys(m.manifest.agents ?? {})) owner.set(`agent:${k}`, m.name);
    for (const c of Object.keys(m.manifest.connections ?? {})) owner.set(`connection:${c}`, m.name);
  }
  const bare = (s: string) => s.replace(/\?$/, "");
  const deps = (m: LoadedModule) => {
    const man = m.manifest;
    // Required names must publish first; optional ones (`name?`) are preferred first, but never break a cycle the wrong
    // way round.
    const conn = (k: string) => owner.get(`connection:${bare(k)}`);
    const named = (opt: boolean) => {
      const pick = (keys: string[]) => keys.filter((k) => k.endsWith("?") === opt);
      return [
        ...(opt ? [] : [...(man.requires ?? []), ...Object.values(man.routines ?? {}).map((r) => owner.get(`agent:${r.agent}`)), ...Object.values(man.agents ?? {}).map((a) => owner.get(`agent:${a.reports_to ?? ""}`))]),
        ...Object.values(man.agents ?? {}).flatMap((a) => pick(Object.keys(a.connections ?? {})).map(conn)),
        ...pick(Object.keys(man.uses ?? {})).map(conn),
        ...pick(man.needs ?? []).map((n) => conn(n) ?? bare(n)),
        ...pick(Object.keys(man.contributes ?? {})).map((k) => bare(k).split(".")[0]),
      ].filter((n): n is string => typeof n === "string" && n !== m.name);
    };
    return { required: new Set(named(false)), preferred: new Set(named(true)) };
  };
  const left = [...mods].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.name.localeCompare(b.name));
  const done = new Set<string>();
  const out: LoadedModule[] = [];
  while (left.length) {
    const ready = (names: Set<string>) => [...names].every((d) => done.has(d) || !left.some((x) => x.name === d));
    const all = left.findIndex((m) => { const d = deps(m); return ready(d.required) && ready(d.preferred); });
    const i = all >= 0 ? all : left.findIndex((m) => ready(deps(m).required));
    const [next] = left.splice(i < 0 ? 0 : i, 1);
    if (!next) break;
    done.add(next.name);
    out.push(next);
  }
  return out;
}

// A module's setting as the install holds it now; phase 5 binds the live rows, until then the declared default.
export type SettingsView = { get(module: string, key: string): string | undefined };

const SETTING_REF = /\$\{settings\.([A-Za-z0-9_.-]+)\}/g;
/** Whether `text` still holds a `${settings.x}` placeholder, which is not an address or a header value yet. */
export const hasSettingRef = (text: string): boolean => new RegExp(SETTING_REF.source).test(text);

/** The module with every `${settings.x}` of a connection's address, base and headers replaced by the setting's value; a setting with no value stays a placeholder, which no request is sent for. */
function withSettings(m: LoadedModule, view: SettingsView): LoadedModule {
  const conns = m.manifest.connections;
  if (!conns) return m;
  const sub = (text: string) => text.replace(SETTING_REF, (all, key: string) => view.get(m.name, key) ?? all);
  const connections = Object.fromEntries(
    Object.entries(conns).map(([name, c]) => {
      const t = c.transport;
      // A public OAuth client id may be a setting too (GitHub's device client).
      const auth = t.kind === "mcp" || t.kind === "http" ? t.auth : undefined;
      const client = typeof auth === "object" && "oauth" in auth ? auth.oauth.client : undefined;
      const withAuth = client?.id && typeof auth === "object" && "oauth" in auth ? { auth: { oauth: { ...auth.oauth, client: { ...client, id: sub(client.id) } } } } : {};
      if (t.kind === "mcp") return [name, { ...c, transport: { ...t, url: sub(t.url), ...(t.headers ? { headers: Object.fromEntries(Object.entries(t.headers).map(([k, v]) => [k, sub(v)])) } : {}), ...withAuth } }];
      if (t.kind === "http") return [name, { ...c, transport: { ...t, base: sub(t.base), ...withAuth } }];
      return [name, c];
    }),
  );
  return { ...m, manifest: { ...m.manifest, connections } };
}

type LoadOpts = {
  settings: SettingsView;
  bundles: Bundles;
  sandbox: Sandbox | { unavailable: string };
  decl: DeclOpts;
  prepare?(m: LoadedModule): Promise<{ ok: true } | Refused>;
};

// Validates every manifest; one module's failure is its own status row and never stops the others. Every module is
// read before any publishes, so a declaration may name a module that publishes after it.
// The kernel's own connections (the model providers) hang off a module row that has no folder: its digest marks it, so
// the loader never takes it for a module whose folder is gone.
export const KERNEL_DIGEST = "kernel";
export async function seedKernelModule(store: Store, ws: WorkspaceId, name: string, connections: readonly string[]): Promise<void> {
  await store.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', $3, 'loaded') on conflict do nothing", [ws, name, KERNEL_DIGEST]);
    const mod = await tx.query("select digest from core.modules where workspace_id = $1 and name = $2", [ws, name]);
    if (mod.rows[0]?.digest !== KERNEL_DIGEST) throw new Error(`modhost: a module named ${name} holds the kernel's own name`);
    for (const c of connections) {
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{\"kind\":\"kernel\"}', 'needs_connect') on conflict do nothing", [ws, c, name]);
      const own = await tx.query("select module from core.connections where workspace_id = $1 and name = $2", [ws, c]);
      if (own.rows[0]?.module !== name) throw new Error(`modhost: module ${String(own.rows[0]?.module)} holds the kernel's connection ${c}`);
    }
  });
}

type Folder = ReturnType<typeof folders>[number];
type ReadOpts = Pick<LoadOpts, "bundles" | "sandbox">;
// One folder read under the loader's rules: the name it claims, and its module or why it is refused. Reading touches
// only its own files, so any error there is that module's refusal.
async function readFolder(f: Folder, o: ReadOpts, kernel: Set<string>): Promise<{ name: string; tier: Tier; digest: string; module?: LoadedModule; why?: string }> {
  const folder = f.dir.split("/").pop() ?? f.dir;
  let r: LoadedModule | Refused;
  try {
    r = f.refused !== undefined ? { refused: f.refused } : await readModule(f.dir, f.tier, o.bundles, o.sandbox);
  } catch (err) {
    r = { refused: errText(err) };
  }
  if ("refused" in r) return { name: f.pin ?? folder, tier: f.tier, digest: sha256(f.dir || (f.pin ?? folder)), why: r.refused };
  const at = { name: r.name, tier: f.tier, digest: r.digest };
  if (f.pin !== undefined && r.name !== f.pin) return { ...at, why: `manifest name ${r.name} differs from its pin ${f.pin}` };
  if (f.pin === undefined && r.name !== folder && f.tier !== "third-party") return { ...at, why: `manifest name ${r.name} differs from its folder ${folder}` };
  if (kernel.has(r.name)) return { ...at, why: `the kernel's own connections use the name ${r.name}` };
  return { ...at, module: r };
}

/**
 * One module read the way a load finds it, for a module turned on while the host runs: the first folder claiming the
 * name (official, then its pin, then local, then third-party) decides, so a refused pin refuses the module and an
 * unpinned folder of the same name never stands in for it. Undefined: no folder holds it.
 */
export async function readNamed(store: Store, ws: WorkspaceId, dirs: ModuleDirs, name: string, o: ReadOpts) {
  const kernel = new Set((await store.pool.query("select name from core.modules where workspace_id = $1 and digest = $2", [ws, KERNEL_DIGEST])).rows.map((r) => String(r.name)));
  const all = folders(dirs);
  const claimOf = (f: Folder) => f.pin ?? (f.tier === "third-party" ? undefined : (f.dir.split("/").pop() ?? f.dir));
  for (const f of all) {
    // An official or local folder claims its folder's name, a pin its own: only a third-party folder must be read.
    const claims = claimOf(f);
    if (claims !== undefined && claims !== name) continue;
    // An official name a local folder or a pin also claims stays refused, as at load (`loadModules`).
    // Each candidate is read, as the load reads it (an unpinned third-party folder claims by its manifest), so a folder
    // whose manifest names another module is no clash.
    let clash: Folder | undefined;
    if (f.tier === "official") for (const g of all) if (!clash && g.tier !== "official" && (claimOf(g) ?? name) === name && (await readFolder(g, o, kernel)).name === name) clash = g;
    if (clash) return { name, tier: "official" as const, digest: sha256(f.dir), why: reservedNameWhy(name, clash.tier, clash.dir || name) };
    const got = await readFolder(f, o, kernel);
    // The folder that claims the name decides, even when its manifest names another module.
    if (claims === name) return got.name === name ? got : { ...got, name, why: got.why ?? `its folder holds module ${got.name}` };
    if (got.name === name) return got;
  }
  return undefined;
}

/** Every module agent's grants and the recipes seeded again against the modules running now: none reach a module that left. */
export async function settleDeclarations(store: Store, ws: WorkspaceId, modules: Map<string, LoadedModule>, seed: DeclOpts["seed"]): Promise<void> {
  await store.tx(async (tx) => {
    await lockDeclarations(tx, ws);
    const settled = { tx, ws, all: modules, admitted: modules, settled: true };
    await seedGrants(settled, seed);
    await settleContributions(settled);
    await refreshRecipes(settled);
  });
}

/** A module turned off keeps nothing that reaches it: no tools, schedules, prompts or agents. */
export async function retractModule(tx: Tx, ws: WorkspaceId, name: string): Promise<void> {
  await tx.query("delete from core.tools t using core.connections c where c.workspace_id = $1 and c.module = $2 and t.workspace_id = c.workspace_id and t.connection = c.name", [ws, name]);
  await retractDeclarations(tx, ws, name);
  await dropParked(tx, ws, name);
}

export async function loadModules(store: Store, ws: WorkspaceId, dirs: ModuleDirs, o: LoadOpts): Promise<Registry> {
  const modules = new Map<string, LoadedModule>();
  const refused = new Map<string, string>();
  const kernel = new Set((await store.pool.query("select name from core.modules where workspace_id = $1 and digest = $2", [ws, KERNEL_DIGEST])).rows.map((r) => String(r.name)));
  // A module turned off (the settings `module` subject) is not started; its tools are retracted below.
  const off = new Set((await store.pool.query("select name from core.modules where workspace_id = $1 and not enabled", [ws])).rows.map((r) => String(r.name)));
  const read = new Map<string, LoadedModule>();
  const refuse = async (name: string, tier: Tier, why: string, digest: string) => {
    refused.set(name, why);
    read.delete(name);
    // The kernel's row keeps its connections: the refusal is only reported.
    if (!kernel.has(name)) await refuseModule(store, ws, name, tier, why, digest);
  };
  const official = new Map<string, string>();
  for (const f of folders(dirs)) {
    const { name, tier, digest, module, why } = await readFolder(f, o, kernel);
    if (tier === "official") official.set(name, digest);
    // Official names are reserved: a local or third-party module using one refuses the name, the official module with it,
    // so neither runs on the other's schema, grants or ledger until the owner renames theirs.
    const reserved = official.get(name);
    if (tier !== "official" && reserved !== undefined) {
      await refuse(name, "official", reservedNameWhy(name, tier, f.dir || name), reserved);
      continue;
    }
    // Otherwise a later folder claiming a name already taken, readable or not, is skipped: the first (a pin before a local
    // folder before a third-party one) keeps it.
    if (read.has(name) || refused.has(name)) {
      console.error(`modhost: ${f.dir} is not loaded: another module is already named ${name}`);
      continue;
    }
    if (why) await refuse(name, tier, why, digest);
    else if (module && !off.has(name)) read.set(name, module);
  }
  // A connection or agent key two modules of this load declare goes to the more trusted one (official, then local,
  // then third-party; names in order within a tier), whatever order dependencies publish them in.
  // A name a module of this load already owns stays its own: ownership is never moved by a load.
  const claims = new Map<string, string>();
  const owned = await store.pool.query(
    "select 'connection' as kind, name as n, module from core.connections where workspace_id = $1 union all select 'agent', key, module from core.agents where workspace_id = $1 and module is not null",
    [ws],
  );
  // Only a name the incumbent's new revision still declares: one it drops is free for another module in the same load.
  for (const r of owned.rows) {
    const m = read.get(String(r.module));
    const decl = r.kind === "connection" ? m?.manifest.connections : m?.manifest.agents;
    if (decl && Object.hasOwn(decl, String(r.n))) claims.set(`${String(r.kind)} ${String(r.n)}`, String(r.module));
  }
  for (const m of [...read.values()].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.name.localeCompare(b.name))) {
    const names = [...Object.keys(m.manifest.connections ?? {}).map((c) => `connection ${c}`), ...Object.keys(m.manifest.agents ?? {}).map((a) => `agent ${a}`)];
    const taken = names.find((n) => claims.has(n) && claims.get(n) !== m.name);
    if (taken) await refuse(m.name, m.tier, `${taken} belongs to module ${claims.get(taken) ?? "?"}`, m.digest);
    else for (const n of names) claims.set(n, m.name);
  }
  for (const m of publishOrder([...read.values()])) {
    const pub = await publishModule(store, ws, m, { ...o.decl, all: read, admitted: modules, settled: false });
    const prep = "refused" in pub ? pub : o.prepare ? await o.prepare(m) : { ok: true as const };
    if ("refused" in prep) await refuse(m.name, m.tier, prep.refused, m.digest);
    else modules.set(m.name, m);
  }
  // Nothing still recorded reaches a module that is off, wherever its folder is: no tools, schedules, prompts or agents.
  await store.tx(async (tx) => {
    for (const name of off) await retractModule(tx, ws, name);
  });
  // A module loaded before whose folder is gone is refused too, so its connections and tools show it.
  const { rows } = await store.pool.query("select name, tier from core.modules where workspace_id = $1 and state = 'loaded' and enabled and digest <> $2", [ws, KERNEL_DIGEST]);
  for (const row of rows) {
    const name = String(row.name);
    if (modules.has(name) || refused.has(name)) continue;
    refused.set(name, "its folder is gone");
    await refuseModule(store, ws, name, TierName.parse(row.tier), "its folder is gone");
  }
  // Grants seeded while a module that later refused was still in the load are retracted here.
  await settleDeclarations(store, ws, modules, o.decl.seed);
  // A module may publish before the provider whose prospective manifest it read. Once admission is final, a required
  // connection that provider did not make cannot run the consumer: refuse it, and settle again for what it provided.
  for (;;) {
    let refusedAny = false;
    for (const m of [...modules.values()]) {
      const why = await store.tx((tx) => uncoveredRequiredConnection({ tx, ws, all: modules, admitted: modules, settled: true }, m));
      if (!why) continue;
      modules.delete(m.name);
      await refuse(m.name, m.tier, why, m.digest);
      refusedAny = true;
    }
    if (!refusedAny) break;
    await settleDeclarations(store, ws, modules, o.decl.seed);
  }
  // Read from the live map, so a published revision's connections are served at once.
  const ownerOf = (c: string) => {
    const m = [...modules.values()].find((x) => x.manifest.connections && Object.hasOwn(x.manifest.connections, c));
    return m && withSettings(m, o.settings);
  };
  return {
    ws,
    modules,
    refused,
    attests: (c) => {
      const m = ownerOf(c);
      return m?.tier === "official" && m.manifest.connections?.[c]?.attests === true;
    },
    ownerOf,
  };
}
