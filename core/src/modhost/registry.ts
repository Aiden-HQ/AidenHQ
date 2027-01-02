import { aboutOf, type About } from "./about.ts";
import { parseManifest, toolsOf, withLegacyLocalHeader, type Connection, type Manifest, type Tier } from "@aidenhq/core-sdk";
import { revokePolicies } from "../policy/index.ts";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Kind, OperationTypeNode, parse, type DefinitionNode } from "graphql";
import { z } from "zod";
import { AgentId, MarketplacePin, type WorkspaceId } from "../kinds/index.ts";
import type { Channel } from "../notify/index.ts";
import { lockDeclarations, type Store, type Tx } from "../store/index.ts";
import { buildModule } from "./bundle.ts";
import { TIER, type LoadedModule } from "./module.ts";
import { byTrust, contested, ownersOf } from "./claims.ts";
import { authOf, resolveConnections, transportStatus, type ResolvedConnection } from "./connection.ts";

export type { LoadedModule } from "./module.ts";
import { writeApps } from "./apps.ts";
import { loadDeclarations, lockRoutines, Refused as DeclRefused, refreshRecipes, retractDeclarations, retractGrants, seedGrants, settleContributions, settleOffers, type DeclOpts } from "./declarations.ts";
import { GIB, type Sandbox } from "./sandbox.ts";
import { HANGING_PROBLEM, REFUSED_PROBLEM, reportModuleStatus, reportStatus } from "./status.ts";
import { errText, log } from "../kinds/index.ts";
import { dropParked, parkSubscriptions } from "../work/index.ts";

export type Registry = {
  ws: WorkspaceId;
  modules: Map<string, LoadedModule>;
  refused: Map<string, string>;
  // Only a connection an official module declares `attests: true` can carry owner authority.
  attests(connection: string): boolean;
  // The served connection by that name, as its module and settings resolve it now.
  connection(name: string): ResolvedConnection | undefined;
  // Builds every connection again from `modules` and the settings: after a publish, an unpublish or a setting change.
  resolve(): void;
  // Every loaded module's notice transports (a connection's `channel`), read live so a channel turned on can send at once.
  channels(): Channel[];
  // The loaded module holding a host power (`powers:`, official modules only), or none.
  holder(power: Power): LoadedModule | undefined;
};
type Power = NonNullable<LoadedModule["manifest"]["powers"]>[number];

/**
 * What the kernel sends through notice channels as system writes: each transport, typing, unpaired and settle tool, and each
 * entry's own tool (`slack:app:<id>`), so a notice into a thread that came in by another identity is a kernel receipt.
 */
export function channelReceipts(channels: readonly Channel[]): { connection: string; tool: string }[] {
  return channels.flatMap((c) => [
    ...[c.tool, c.typing, c.unpaired, c.settle].flatMap((tool) => (tool ? [{ connection: c.connection, tool }] : [])),
    ...Object.values(c.byEntry ?? {}).map((ref) => {
      const dot = ref.indexOf(".");
      return dot > 0 ? { connection: ref.slice(0, dot), tool: ref.slice(dot + 1) } : { connection: c.connection, tool: ref };
    }),
  ]);
}
/** A module folder fetched at its pinned source (fetch.ts `pinnedRoots`), its manifest naming `name`; or why its source can't be had. */
export type PinnedDir = { name: string; tier: "local" | "third-party" } & ({ dir: string } | { refused: string; /** The source could not be reached or identified yet (a fetch failed, a setting is not loaded): the host tries the pin again, unlike a refusal about what the pin names. */ retry?: true });
export type ModuleDirs = { official: string; local?: string; thirdParty?: string[]; pinned?: PinnedDir[] };
export type Bundles = { lib: string; out: string; sdk: string; builder: string };
type Refused = { refused: string };

const TierName = z.enum(["official", "local", "third-party"]);
const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

/** Why an official module's name is refused when a local or third-party folder uses it too. */
const reservedNameWhy = (name: string, tier: Tier, at: string) =>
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
  if (TIER[tier].buildInSandbox && !sandbox.untrustedOk) return "third-party module code runs only in the Linux sandbox";
  return undefined;
}

async function bundleOf(m: { name: string; tier: Tier; dir: string; digest: string; entry: string }, b: Bundles, sandbox: Sandbox | { unavailable: string }): Promise<string | Refused> {
  const refused = codeRefused(m.tier, sandbox);
  if (refused || "unavailable" in sandbox) return { refused: refused ?? "sandbox unavailable" };
  // The build policy is part of the key: a bundle built in the kernel never answers for one that must be built in the sandbox.
  const key = createHash("sha256").update(TIER[m.tier].buildInSandbox ? "sandboxed" : "kernel").update(m.digest).update(readFileSync(b.sdk)).update(readFileSync(b.builder)).digest("hex").slice(0, 24);
  const out = join(b.out, `${m.name}-${key}.js`);
  if (existsSync(out)) return out;
  mkdirSync(b.out, { recursive: true });
  const stage = mkdtempSync(join(b.out, `.stage-${m.name}-`));
  try {
    if (!TIER[m.tier].buildInSandbox) {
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
/** A module's tree read as the loader reads it: its code built only when the caller passes the loader's build options (the install preview builds none). */
export const readCandidate = (dir: string, tier: Tier, o?: { bundles: Bundles; sandbox: Sandbox | { unavailable: string } }): Promise<LoadedModule | Refused> =>
  readModule(dir, tier, o?.bundles, o?.sandbox ?? { unavailable: "the install preview builds no code" });

async function readModule(dir: string, tier: Tier, b: Bundles | undefined, sandbox: Sandbox | { unavailable: string }): Promise<LoadedModule | Refused> {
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
  if (!p.manifest.worker || !b) return base;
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

// One transaction per module revision: every check first (a connection, agent, setting, label or contribution another
// module owns refuses it), then this revision's module, connection, tool and declaration rows, then the retraction of
// what it no longer declares and every module agent's grants seeded again. A refusal rolls the whole revision back, so
// the previous revision stays whole.
class Taken extends Error {
  constructor(connection: string) {
    super(`connection ${connection} belongs to another module`);
  }
}

/** The loader's options: `all` is every module read for this load, `admitted` those already admitted (see `Load`); `rivals` the
 *  candidates whose names compete with this revision's (default `all`). */
export type PublishOpts = DeclOpts & { all: ReadonlyMap<string, LoadedModule>; admitted: ReadonlyMap<string, LoadedModule>; settled: boolean; rivals?: ReadonlyMap<string, LoadedModule> };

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

function publishTx(store: Store, ws: WorkspaceId, m: LoadedModule, o: PublishOpts): Promise<{ ok: true } | Refused> {
  return store.tx(async (tx) => {
    const r = await publishBody(tx, ws, m, o);
    if ("refused" in r) return r;
    const problem = await consentProblem(tx, ws, m.name, r.before, r.after);
    if (problem) throw new DeclRefused(problem);
    return { ok: true };
  });
}

/** Each agent's grants that count (`toolFacts`) by key, `<connection>.<tool>` to that tool's access now: what a publish is judged by. */
export type GrantView = Map<string, Map<string, string>>;
async function grantView(tx: Tx, ws: WorkspaceId): Promise<GrantView> {
  const { rows } = await tx.query(
    `select a.key, g.connection || '.' || g.tool as t, coalesce(x.access, 'read') as access from core.grants g
       join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
       left join core.tools x on x.workspace_id = g.workspace_id and x.connection = g.connection and x.tool = g.tool
     where g.workspace_id = $1 and (not a.read_only or g.connection = 'core' or x.access = 'read')`,
    [ws],
  );
  const out: GrantView = new Map();
  for (const r of rows) {
    const key = String(r.key);
    out.set(key, (out.get(key) ?? new Map()).set(String(r.t), String(r.access)));
  }
  return out;
}

const RANK: Record<string, number> = { read: 0, write: 1, destructive: 2 };
const StoredConsent = z.object({ consent: MarketplacePin.shape.consent }).loose();
/**
 * Why this publish hands out more than the owner consented to at install or update (the pin's `consent`, as the
 * effective-access preview showed it), or undefined. A tool an agent gains must be one the owner was shown, at an access
 * no wider than shown; a tool it keeps may not have grown wider either. A module with no stored consent (official,
 * local, a pin the owner moved directly) is not checked.
 */
async function consentProblem(tx: Tx, ws: WorkspaceId, module: string, before: GrantView, after: GrantView): Promise<string | undefined> {
  const row = (await tx.query("select source from core.modules where workspace_id = $1 and name = $2", [ws, module])).rows[0];
  const consent = StoredConsent.safeParse(row?.source ?? {}).data?.consent;
  if (!consent) return undefined;
  const shown = new Map(Object.entries(consent).map(([agent, list]) => [agent, new Map(list.map((e) => [e.slice(0, e.lastIndexOf(":")), e.slice(e.lastIndexOf(":") + 1)]))]));
  for (const [agent, tools] of after) {
    for (const [tool, access] of tools) {
      const ok = shown.get(agent)?.get(tool);
      const was = before.get(agent)?.get(tool);
      const rank = RANK[access] ?? 2;
      // Shown: no wider than shown. Not shown: only what the agent already held, at no wider an access.
      if (ok !== undefined ? rank > (RANK[ok] ?? 2) : was === undefined || rank > (RANK[was] ?? 2)) {
        return `access_changed: access changed since you reviewed it (agent ${agent}, ${tool}: ${access}); review again`;
      }
    }
  }
  return undefined;
}

/** What one publish changed: every agent's grants before it (after the declarations lock) and after it, by agent key. */
export type Published = { ok: true; before: GrantView; after: GrantView };

/**
 * One revision's publish inside the caller's transaction: the declarations lock, its rows and declarations, and the grants
 * before and after. `preview`: the install preview's run, which the caller rolls back; it takes nothing it can't undo
 * (no connection status report, no notice, no routine subscription sync), so it never takes the event head.
 */
export async function publishBody(tx: Tx, ws: WorkspaceId, m: LoadedModule, o: PublishOpts): Promise<Published | Refused> {
  await lockDeclarations(tx, ws);
  const before = await grantView(tx, ws);
  // In name order, the order `reportModuleStatus` locks a module's rows in.
  const declared = Object.entries(m.manifest.connections ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const names = declared.map(([n]) => n);
  // The core's own connections (settings changes, the coding tools): no module publishes tools under their names.
  const builtIn = names.find((n) => BUILT_IN_CONNECTIONS.has(n));
  if (builtIn) return { refused: `connection ${builtIn} is the core's own` };
  const claimed = contested(m, await ownersOf(tx, ws, [m], o.admitted), { running: o.admitted, pass: o.all, rivals: (o.rivals ?? o.all).values() });
  if (claimed) return { refused: claimed };
  await lockRoutines(tx, ws, [m.name], o.admitted);
  await upsertModule(tx, ws, m.name, { tier: m.tier, version: m.manifest.version, digest: m.digest, why: null, services: m.manifest.services ?? {}, optIn: m.manifest.opt_in === true, about: aboutOf(m.manifest) });
  if (m.manifest.publish_scope) await tx.query("insert into core.publish_scopes (workspace_id, module, holder_tool) values ($1, $2, $3) on conflict do nothing", [ws, m.name, m.manifest.publish_scope.holder_tool]);
  // Every row this revision may report on is locked before the first status event takes the event head.
  const held = await tx.query(`select name, module from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [ws, names]);
  // A name another module's admitted revision dropped is left until that revision finishes (dropUndeclared): this one takes it now.
  const released = held.rows.flatMap((r) => {
    const was = o.admitted.get(String(r.module));
    return was && was.name !== m.name && was.manifest.connections?.[String(r.name)] === undefined ? [String(r.name)] : [];
  });
  if (released.length) {
    await tx.query("delete from core.tools where workspace_id = $1 and connection = any($2)", [ws, released]);
    await tx.query("delete from core.connections where workspace_id = $1 and name = any($2)", [ws, released]);
  }
  for (const [name, c] of declared) {
    // Ownership is the upsert's own condition, so a racing publisher of the same name loses here, not silently.
    // A problem the loader set (a refusal, hanging) clears with a good revision, and one this revision has replaces
    // the state; an owner's `disabled` stays.
    const state = transportStatus(m, c);
    const up = await tx.query(
      `insert into core.connections (workspace_id, name, module, transport, status, problem, optional) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (workspace_id, name) do update set transport = excluded.transport, optional = excluded.optional
       where core.connections.module = excluded.module
       returning (xmax = 0) as created, status, problem, outage_since is not null as outage, connected_at, last_ok_at`,
      [ws, name, m.name, JSON.stringify(c.transport), state.status, state.problem, c.optional === true],
    );
    if (!up.rowCount) throw new Taken(name);
    // A problem the loader set (a refusal, hanging) clears with this revision's own status; one this revision has
    // reports it, and an owner's `disabled` stays (reportStatus keeps it). A vendor outage is not the module's: it stays,
    // with when it began, until the vendor answers. A module that still has worker code keeps its hanging mark until
    // the admitted revision answers and clears it with the connection's saved state.
    const keepHang = m.bundle !== undefined && up.rows[0]?.status === "problem" && up.rows[0]?.problem === HANGING_PROBLEM;
    const outage = up.rows[0]?.outage === true && state.status !== "problem";
    if (!o.preview && !keepHang && !outage && (up.rows[0]?.status === "problem" || (state.status === "problem" && up.rows[0]?.created !== true))) {
      const s = state.status === "problem" ? { status: "problem" as const, problem: state.problem ?? "it failed its last check", reason: "module_down" as const } : await cleared(tx, ws, name, c, state.status, up.rows[0]);
      if (s) await reportStatus(tx, ws, name, s);
    }
    // A connection (re)created here starts ungranted: grants left from a module that gave the name up never carry over.
    if (up.rows[0]?.created === true) {
      await tx.query("delete from core.grants where workspace_id = $1 and connection = $2", [ws, name]);
      await tx.query("delete from core.grant_seeds where workspace_id = $1 and connection = $2", [ws, name]);
      await revokePolicies(tx, ws, { connection: name });
    }
    await upsertTools(tx, ws, name, c, toolsOf(c));
  }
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
  return { ok: true, before, after: await grantView(tx, ws) };
}

const Marks = z.object({ problem: z.string().nullable(), connected_at: z.date().nullable(), last_ok_at: z.date().nullable() });
/** A loader's problem cleared: a connection that still holds its sign-in reads connected, with its own marks. The module failed, not the sign-in. Another problem of one (its own check failed) is left to the next check, and a pairing to its adapter, which the minute pass asks. */
async function cleared(tx: Tx, ws: WorkspaceId, name: string, c: Connection, status: "connected" | "needs_connect", row: unknown): Promise<Parameters<typeof reportStatus>[3] | undefined> {
  const was = Marks.parse(row);
  const auth = authOf(c);
  if (status === "needs_connect") {
    const loaders = was.problem === HANGING_PROBLEM || was.problem?.startsWith(REFUSED_PROBLEM) === true;
    if (auth.kind === "pairing") return loaders || !was.last_ok_at ? { status, reason: null } : undefined;
    const saved = await tx.query("select 1 from core.connection_accounts where workspace_id = $1 and connection = $2 and is_default", [ws, auth.kind === "credential" ? auth.credential : name]);
    if (!saved.rowCount) return { status, reason: null };
    if (!loaders) return undefined;
  }
  return { status: "connected", reason: null, how: "module", ...(was.connected_at ? { connectedAt: was.connected_at } : {}), ...(was.last_ok_at ? { lastOkAt: was.last_ok_at } : {}) };
}

/**
 * What a revision no longer declares goes once it runs (its migration and its worker both took it): its dropped tools with
 * their grants, its dropped connections with their accounts, and its dropped agents stop. Until then a revision refused at
 * either step leaves the running one's rows whole. Repeating it changes nothing.
 */
export async function dropUndeclared(store: Store, ws: WorkspaceId, m: LoadedModule): Promise<void> {
  await store.tx(async (tx) => {
    await lockDeclarations(tx, ws);
    // Another process may have published a newer revision since: that revision's own run of this decides.
    const now = await tx.query("select digest from core.modules where workspace_id = $1 and name = $2", [ws, m.name]);
    if (now.rows[0]?.digest !== m.digest) return;
    const declared = Object.entries(m.manifest.connections ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [name, c] of declared) {
      const gone = await tx.query("delete from core.tools where workspace_id = $1 and connection = $2 and not (tool = any($3)) returning tool", [ws, name, toolsOf(c).map((t) => t.tool)]);
      await retractGrants(tx, ws, name, gone.rows.map((r) => String(r.tool)));
    }
    const stale = await tx.query("delete from core.connections where workspace_id = $1 and module = $2 and not (name = any($3)) returning name", [ws, m.name, declared.map(([n]) => n)]);
    if (stale.rows.length) await tx.query("delete from core.tools where workspace_id = $1 and connection = any($2)", [ws, stale.rows.map((r) => String(r.name))]);
    for (const r of stale.rows) await revokePolicies(tx, ws, { connection: String(r.name) });
    // An agent this revision no longer declares stops; it keeps its key, so no other module takes its history.
    const stopped = await tx.query("update core.agents set enabled = false where workspace_id = $1 and module = $2 and not (key = any($3)) and template is null returning id", [ws, m.name, Object.keys(m.manifest.agents ?? {})]);
    for (const r of stopped.rows) await revokePolicies(tx, ws, { agent: AgentId.parse(r.id) });
  });
}

// A connection's declared tools, one statement: each row holds its access, signing, review, send declaration and whether its
// results are fenced. The description, input schema and drift are the catalog's (tools.ts), which a reload leaves as they are.
async function upsertTools(tx: Tx, ws: WorkspaceId, connection: string, c: Connection, tools: ReturnType<typeof toolsOf>) {
  // A name declared twice keeps the last, as one upsert after another did.
  const rows = [...new Map(tools.map((t) => [t.tool, t])).values()];
  if (!rows.length) return;
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, signs, review, sends, fenced, owner_actions, visibility, egress, outside, grants)
     select $1, $2, t.tool, t.access, t.signs, t.review, t.sends::jsonb, $8, t.owner_actions::jsonb, t.visibility, t.egress, t.outside::jsonb, t.grants
     from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $9::text[], $10::text[], $11::boolean[], $12::text[], $13::text[]) as t(tool, access, signs, review, sends, owner_actions, visibility, egress, outside, grants)
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, signs = excluded.signs, review = excluded.review, sends = excluded.sends, fenced = excluded.fenced,
       owner_actions = excluded.owner_actions, visibility = excluded.visibility, egress = excluded.egress, outside = excluded.outside, grants = excluded.grants`,
    [
      ws,
      connection,
      rows.map((t) => t.tool),
      rows.map((t) => t.access),
      rows.map((t) => t.signs),
      // A `${settings.x}` review resolves through live settings (phase 5); until then it is the strictest, never weaker.
      rows.map((t) => (t.review === "none" ? "none" : t.review === "ai" ? "ai" : "owner")),
      rows.map((t) => (Object.hasOwn(c.sends, t.tool) ? JSON.stringify(c.sends[t.tool]) : null)),
      c.returns === "untrusted",
      rows.map((t) => JSON.stringify(c.tools.owner_actions?.[t.tool] ?? [])),
      // Where a write can be seen: a message to a person, else as declared; undeclared reads as external.
      rows.map((t) => (t.access === "read" ? null : c.sends[t.tool]?.to_person ? "person" : (c.sends[t.tool]?.visibility ?? "external"))),
      rows.map((t) => c.tools.egress?.includes(t.tool) === true),
      rows.map((t) => (c.outside?.[t.tool] ? JSON.stringify(c.outside[t.tool]) : null)),
      rows.map((t) => t.grants),
    ],
  );
  // A tool not on the owner's list (now): the owner's mark on its grants goes, so one that comes back to the list is retracted below.
  await tx.query("update core.grants set by_owner = false where workspace_id = $1 and connection = $2 and by_owner and tool = any($3)", [ws, connection, rows.filter((t) => t.grants === "any").map((t) => t.tool)]);
  // A tool that comes to need the owner's own grant starts ungranted: a grant made on other terms is not one.
  await retractGrants(tx, ws, connection, rows.filter((t) => t.grants === "none").map((t) => t.tool));
  await retractGrants(tx, ws, connection, rows.filter((t) => t.grants === "owner").map((t) => t.tool), { byOwner: "stay" });
}

async function upsertModule(tx: Tx, ws: WorkspaceId, name: string, r: { tier: Tier; version: string | null; digest: string; why: string | null; services: Record<string, unknown>; optIn?: boolean; about?: About }) {
  // `enabled` is set only when the row is made: from then on it is the owner's.
  await tx.query(
    `insert into core.modules (workspace_id, name, tier, version, digest, state, why, services, enabled, about) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (workspace_id, name) do update set tier = excluded.tier, version = excluded.version, digest = excluded.digest, state = excluded.state, why = excluded.why,
       services = excluded.services, about = coalesce(excluded.about, core.modules.about), loaded_at = now()`,
    [ws, name, r.tier, r.version, r.digest, r.why === null ? "loaded" : "refused", r.why, JSON.stringify(r.services), r.optIn !== true, r.about ? JSON.stringify(r.about) : null],
  );
}

// A refused module keeps its row with the reason; its connections show the problem (an owner's `disabled` stays) and
// its tools are retracted, so nothing still recorded reaches a module that no longer runs. A good revision writes them
// again. The others load on. Its apps stay enabled rows: every app path also requires the module loaded, so a refused module's
// apps read as unavailable (app_list names them), while only the module leaving or a revision dropping an app disables it.
export async function refuseModule(store: Store, ws: WorkspaceId, name: string, tier: Tier, why: string, digest = "") {
  await store.tx(async (tx) => {
    await lockRoutines(tx, ws, [name]);
    await upsertModule(tx, ws, name, { tier, version: null, digest, why, services: {} });
    await reportModuleStatus(tx, ws, name, { status: "problem", problem: `${REFUSED_PROBLEM}${why}`, reason: "module_down" });
    await tx.query("delete from core.tools t using core.connections c where c.workspace_id = $1 and c.module = $2 and t.workspace_id = c.workspace_id and t.connection = c.name", [ws, name]);
    // Its subscriptions go with its declarations; where they stood is kept, so what was logged meanwhile is delivered when it loads.
    await parkSubscriptions(tx, ws, name);
    await retractDeclarations(tx, ws, name);
  });
}

// The order modules publish in: a module after the ones it names (requires, a routine's or manager's agent, a grant's
// connection, a contribution's point), names in order otherwise; a cycle falls back to name order.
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
        ...pick(Object.keys(man.recipe?.uses ?? {})).map(conn),
        ...pick(man.recipe?.needs ?? []).map((n) => conn(n) ?? bare(n)),
        ...pick(Object.keys(man.contributes ?? {})).map((k) => bare(k).split(".")[0]),
      ].filter((n): n is string => typeof n === "string" && n !== m.name);
    };
    return { required: new Set(named(false)), preferred: new Set(named(true)) };
  };
  const left = [...mods].sort(byTrust);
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

/** The registry over a live module map: its connections are resolved again by `resolve()`. */
export function registryOf(ws: WorkspaceId, modules: Map<string, LoadedModule>, refused: Map<string, string>, setting: (m: LoadedModule, key: string) => string | undefined): Registry {
  let connections = resolveConnections(modules.values(), setting);
  // In the modules' declared order (`channel.order`, then name): the owner's order while the `channels` setting is unsaved.
  const orderOf = (m: LoadedModule) => Object.values(m.manifest.connections ?? {}).find((c) => c.channel)?.channel?.order ?? Infinity;
  // The connection a setup step pairs the owner on before this one has anyone to send to.
  const pairedOn = (m: LoadedModule, connection: string) => (m.manifest.setup_flows ?? []).flatMap((f) => f.steps).flatMap((s) => (s.kind === "wait" && s.pairs !== undefined && (s.pending_on ?? s.pairs) === connection ? [s.pairs] : []))[0];
  const channels = (): Channel[] =>
    [...modules.values()]
      .sort((a, b) => orderOf(a) - orderOf(b) || (a.name < b.name ? -1 : 1))
      .flatMap((m) =>
        Object.entries(m.manifest.connections ?? {}).flatMap(([connection, c]) => {
          const pairs = pairedOn(m, connection);
          return c.channel ? [{ module: m.name, ...(pairs ? { pairs } : {}), ...(c.sends?.[c.channel.send]?.verify?.format === "webpush" ? { devices: true as const } : {}), connection, tool: c.channel.send, silent: c.channel.silent === true, ...(c.channel.typing ? { typing: c.channel.typing } : {}), ...(c.channel.unpaired ? { unpaired: c.channel.unpaired } : {}), ...(c.channel.settle ? { settle: c.channel.settle } : {}), ...(c.channel.by_entry ? { byEntry: c.channel.by_entry } : {}) }] : [];
        }),
      );
  return {
    ws,
    modules,
    refused,
    attests: (c) => connections.get(c)?.attests === true,
    connection: (name) => connections.get(name),
    resolve() {
      connections = resolveConnections(modules.values(), setting);
    },
    channels,
    holder: (power) => [...modules.values()].find((m) => m.manifest.powers?.includes(power) === true),
  };
}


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
type ReadOpts = { bundles: Bundles; sandbox: Sandbox | { unavailable: string } };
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
  // A local module loaded from its pin decides its rules from that pin's own rules/ folder (absent: null), never the
  // instance repository's head.
  return { ...at, module: f.tier === "local" && f.pin !== undefined ? { ...r, pinnedRulesDir: join(dirname(f.dir), "rules") } : r };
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
    // An official name a local folder or a pin also claims stays refused, as at load (`readModules`).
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
export async function settleDeclarations(store: Store, ws: WorkspaceId, modules: Map<string, LoadedModule>, seed: DeclOpts["seed"], o?: { offers: boolean }): Promise<void> {
  await store.tx(async (tx) => {
    await lockDeclarations(tx, ws);
    await lockRoutines(tx, ws, [], modules);
    const settled = { tx, ws, all: modules, admitted: modules, settled: true };
    await seedGrants(settled, seed);
    await settleContributions(settled, o);
    await refreshRecipes(settled);
  });
}

/** Once the boot's admission is final: the modules left announce their offers and mark the services' introduction. */
export async function settleServices(store: Store, ws: WorkspaceId): Promise<void> {
  await store.tx(async (tx) => {
    await lockDeclarations(tx, ws);
    await settleOffers(tx, ws);
  });
}

/** Modules turned off keep nothing that reaches them: no tools, schedules, prompts or agents. All their routines are locked together, in the one order a publish takes them. */
export async function retractModules(tx: Tx, ws: WorkspaceId, names: string[]): Promise<void> {
  await lockRoutines(tx, ws, names);
  for (const name of names) {
    await tx.query("delete from core.tools t using core.connections c where c.workspace_id = $1 and c.module = $2 and t.workspace_id = c.workspace_id and t.connection = c.name", [ws, name]);
    await retractDeclarations(tx, ws, name);
    await dropParked(tx, ws, name);
  }
}

/**
 * Every module folder read under the loader's rules, before anything publishes: the revisions a start admits, the modules
 * refused on read (their rows say why) and the modules turned off. Official names are reserved, and the first folder that
 * claims a name keeps it (a pin before a local folder before a third-party one).
 */
export async function readModules(store: Store, ws: WorkspaceId, dirs: ModuleDirs, o: ReadOpts): Promise<{ read: Map<string, LoadedModule>; refused: Map<string, string>; off: Set<string> }> {
  const refused = new Map<string, string>();
  const kernel = new Set((await store.pool.query("select name from core.modules where workspace_id = $1 and digest = $2", [ws, KERNEL_DIGEST])).rows.map((r) => String(r.name)));
  // A module turned off (the settings `module` subject) is not started; its tools are retracted after the start's admission.
  const rows = (await store.pool.query("select name, enabled from core.modules where workspace_id = $1", [ws])).rows;
  const off = new Set(rows.flatMap((r) => (r.enabled ? [] : [String(r.name)])));
  const known = new Set(rows.map((r) => String(r.name)));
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
      log("error", "modhost", `${f.dir} is not loaded: another module is already named ${name}`);
      continue;
    }
    if (why) await refuse(name, tier, why, digest);
    else if (module?.manifest.opt_in && !known.has(name)) {
      // One that starts off is off from its first start: its row is made now, so it is listed and can be turned on.
      await store.tx((tx) => upsertModule(tx, ws, name, { tier, version: module.manifest.version, digest, why: null, services: module.manifest.services ?? {}, optIn: true, about: aboutOf(module.manifest) }));
      off.add(name);
    } else if (module && !off.has(name)) read.set(name, module);
    // An off module is not published, so what it says about turning it on is written here.
    else if (module) await store.pool.query("update core.modules set about = $3 where workspace_id = $1 and name = $2", [ws, name, JSON.stringify(aboutOf(module.manifest))]);
  }
  return { read, refused, off };
}
