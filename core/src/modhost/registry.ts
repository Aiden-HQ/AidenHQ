import { parseManifest, toolsOf, type Connection, type Manifest, type Tier } from "@aidenhq/core-sdk";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { Kind, OperationTypeNode, parse, type DefinitionNode } from "graphql";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { buildModule } from "./bundle.ts";
import type { LoadedModule } from "./module.ts";

export type { LoadedModule } from "./module.ts";
import { retractApps, writeApps } from "./apps.ts";
import { loadDeclarations, Refused as DeclRefused, refreshRecipes, retractDeclarations, seedGrants, type DeclOpts } from "./declarations.ts";
import { GIB, type Sandbox } from "./sandbox.ts";
import { reportModuleStatus, reportStatus } from "./status.ts";

export type Registry = {
  ws: WorkspaceId;
  modules: Map<string, LoadedModule>;
  refused: Map<string, string>;
  // Modules read whose switch is off (`core.modules.enabled`); modules read but refused at publish (a missing dependency,
  // perhaps), retried when another module changes; and every module folder with the digest last read there.
  off: Map<string, LoadedModule>;
  parked: Map<string, LoadedModule>;
  folders: Map<string, { dir: string; tier: Tier; digest: string }>;
  // Only a connection an official module declares `attests: true` can carry owner authority.
  attests(connection: string): boolean;
  ownerOf(connection: string): LoadedModule | undefined;
};
/** A module folder fetched at its pinned source (fetch.ts `pinnedRoots`), its manifest naming `name`; or why its source can't be had. */
export type PinnedDir = { name: string; tier: "local" | "third-party" } & ({ dir: string } | { refused: string });
export type ModuleDirs = { official: string; local?: string; thirdParty?: string[]; pinned?: PinnedDir[] };
export type Bundles = { lib: string; out: string; sdk: string; builder: string };
type Refused = { refused: string };

const TierName = z.enum(["official", "local", "third-party"]);
const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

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
function notReadOnly(doc: string): string | undefined {
  let definitions: readonly DefinitionNode[];
  try {
    definitions = parse(doc).definitions;
  } catch (err) {
    return `does not parse: ${err instanceof Error ? err.message : String(err)}`;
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
  const key = createHash("sha256").update(m.digest).update(readFileSync(b.sdk)).update(readFileSync(b.builder)).digest("hex").slice(0, 24);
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
    copyFileSync(built, out);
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
    return { refused: `manifest.yaml is not YAML: ${err instanceof Error ? err.message : String(err)}` };
  }
  const p = parseManifest(raw, tier);
  if (!p.ok) return { refused: p.errors.join("; ") };
  const graphql = graphqlOf(dir, p.manifest);
  if ("refused" in graphql) return graphql;
  const base = { name: p.manifest.name, tier, dir, digest, manifest: p.manifest, later: p.later, graphql };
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
export type PublishOpts = DeclOpts & { all: ReadonlyMap<string, LoadedModule>; admitted: ReadonlyMap<string, LoadedModule>; settled: boolean };

export async function publishModule(store: Store, ws: WorkspaceId, m: LoadedModule, o: PublishOpts): Promise<{ ok: true } | Refused> {
  try {
    return await publishTx(store, ws, m, o);
  } catch (err) {
    if (err instanceof Taken || err instanceof DeclRefused) return { refused: err.message };
    throw err;
  }
}

// `core` (settings, settings/executor.ts) and `code` (the coding tools, sandbox/session.ts) are served by the core.
const BUILT_IN_CONNECTIONS = new Set(["core", "code"]);

// Revisions of one workspace publish one at a time: each seeds every module agent's grants.
const lockDeclarations = (tx: Tx, ws: WorkspaceId) => tx.query("select pg_advisory_xact_lock(hashtext('core.declarations:' || $1))", [ws]);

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
    await upsertModule(tx, ws, m.name, { tier: m.tier, digest: m.digest, why: null, later: m.later, services: m.manifest.services ?? {} });
    // Every row this revision may report on is locked before the first status event takes the event head.
    await tx.query(`select 1 from core.connections where workspace_id = $1 and name = any($2) order by name collate "C" for update`, [ws, names]);
    for (const [name, c] of declared) {
      // Ownership is the upsert's own condition, so a racing publisher of the same name loses here, not silently.
      // A problem the loader set (a refusal, hanging) clears with a good revision, and one this revision has replaces
      // the state; an owner's `disabled` stays.
      const state = transportStatus(m, c);
      const up = await tx.query(
        `insert into core.connections (workspace_id, name, module, transport, status, problem) values ($1, $2, $3, $4, $5, $6)
         on conflict (workspace_id, name) do update set transport = excluded.transport
         where core.connections.module = excluded.module
         returning (xmax = 0) as created, status`,
        [ws, name, m.name, JSON.stringify(c.transport), state.status, state.problem],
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
    `insert into core.tools (workspace_id, connection, tool, access, signs, review, sends, fenced) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, signs = excluded.signs, review = excluded.review, sends = excluded.sends, fenced = excluded.fenced`,
    [ws, connection, t.tool, t.access, t.signs, review, Object.hasOwn(c.sends, t.tool) ? JSON.stringify(c.sends[t.tool]) : null, c.returns === "untrusted"],
  );
}

async function upsertModule(tx: Tx, ws: WorkspaceId, name: string, r: { tier: Tier; digest: string; why: string | null; later: Record<string, unknown>; services: Record<string, unknown> }) {
  await tx.query(
    `insert into core.modules (workspace_id, name, tier, digest, state, why, later, services) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, name) do update set tier = excluded.tier, digest = excluded.digest, state = excluded.state, why = excluded.why, later = excluded.later,
       services = excluded.services, loaded_at = now()`,
    [ws, name, r.tier, r.digest, r.why === null ? "loaded" : "refused", r.why, JSON.stringify(r.later), JSON.stringify(r.services)],
  );
}

// A refused module keeps its row with the reason; its connections show the problem (an owner's `disabled` stays) and
// its tools are retracted, so nothing still recorded reaches a module that no longer runs. A good revision writes them
// again. The others load on.
export async function refuseModule(store: Store, ws: WorkspaceId, name: string, tier: Tier, why: string, digest = "") {
  await store.tx(async (tx) => {
    await upsertModule(tx, ws, name, { tier, digest, why, later: {}, services: {} });
    await reportModuleStatus(tx, ws, name, { status: "problem", problem: `module refused: ${why}` });
    await tx.query("delete from core.tools t using core.connections c where c.workspace_id = $1 and c.module = $2 and t.workspace_id = c.workspace_id and t.connection = c.name", [ws, name]);
    await retractDeclarations(tx, ws, name);
    await retractApps(tx, ws, name);
  });
}

// A module switched off keeps its rows (schedules, agents, grants, connections, tools with their drift holds) and
// serves nothing: policy refuses its connections and agents, its schedules file nothing, and its prompts, labels and
// contributions go until switching it on publishes them again.
async function switchOff(tx: Tx, ws: WorkspaceId, name: string) {
  await tx.query("delete from core.module_prompts where workspace_id = $1 and module = $2", [ws, name]);
  await tx.query("delete from core.module_labels where workspace_id = $1 and module = $2", [ws, name]);
  await tx.query("delete from core.module_contributions where workspace_id = $1 and contributor = $2", [ws, name]);
}

// What a folder holds now, as the switches compare it: its digest, or why it has none.
function folderDigest(dir: string): string {
  try {
    const d = digestOf(dir);
    return typeof d === "string" ? d : `refused:${d.refused}`;
  } catch (err) {
    return `refused:${err instanceof Error ? err.message : String(err)}`;
  }
}

const Switch = z.object({ name: z.string(), enabled: z.boolean() });
const switches = async (store: Store, ws: WorkspaceId) =>
  (await store.pool.query("select name, enabled from core.modules where workspace_id = $1", [ws])).rows.map((r) => Switch.parse(r));

/**
 * Makes the running modules match each module's switch and folder (the host's answer to `module.changed`): one switched
 * off stops serving; one switched on, or one whose folder's digest changed (a new source the updater put there), is read
 * again and published in dependency order, or refused like at load. Returns the modules that changed.
 */
export async function applySwitches(store: Store, reg: Registry, o: LoadOpts): Promise<string[]> {
  const ws = reg.ws;
  const changed: string[] = [];
  const rows = await switches(store, ws);
  for (const r of rows) {
    const running = reg.modules.get(r.name);
    // A parked module switched off waits as off, so switching it on publishes it again.
    const parked = reg.parked.get(r.name);
    if (!r.enabled && parked) {
      reg.parked.delete(r.name);
      reg.off.set(r.name, parked);
    }
    if (r.enabled || !running) continue;
    reg.modules.delete(r.name);
    reg.off.set(r.name, running);
    await store.tx((tx) => switchOff(tx, ws, r.name));
    changed.push(r.name);
  }
  const refuse = async (name: string, tier: Tier, why: string, digest: string, read?: LoadedModule) => {
    reg.modules.delete(name);
    reg.off.delete(name);
    if (read) reg.parked.set(name, read);
    else reg.parked.delete(name);
    reg.refused.set(name, why);
    await refuseModule(store, ws, name, tier, why, digest);
  };
  const fresh: LoadedModule[] = [];
  for (const r of rows) {
    const f = reg.folders.get(r.name);
    if (!r.enabled || !f) continue;
    const digest = folderDigest(f.dir);
    const running = reg.modules.get(r.name);
    const off = reg.off.get(r.name);
    if (running ? running.digest === digest : !off && f.digest === digest) continue;
    changed.push(r.name);
    reg.parked.delete(r.name);
    let m: LoadedModule | Refused;
    try {
      m = off && off.digest === digest ? off : await readModule(f.dir, f.tier, o.bundles, o.sandbox);
    } catch (err) {
      m = { refused: err instanceof Error ? err.message : String(err) };
    }
    f.digest = digest;
    if ("refused" in m) await refuse(r.name, f.tier, m.refused, digest);
    else if (m.name !== r.name) await refuse(r.name, f.tier, `manifest name ${m.name} differs from module ${r.name}`, digest);
    else fresh.push(m);
  }
  // A change may bring back what a parked module needed: it publishes again with the batch.
  if (changed.length) for (const r of rows) {
    const p = reg.parked.get(r.name);
    if (r.enabled && p && !fresh.some((m) => m.name === p.name)) fresh.push(p);
  }
  const all = new Map([...reg.modules, ...fresh.map((m) => [m.name, m] as const)]);
  for (const m of publishOrder(fresh)) {
    const pub = await publishModule(store, ws, m, { ...o.decl, all, admitted: reg.modules, settled: true });
    const prep = "refused" in pub ? pub : o.prepare ? await o.prepare(m) : pub;
    if ("refused" in prep) await refuse(m.name, m.tier, prep.refused, m.digest, m);
    else {
      reg.parked.delete(m.name);
      reg.off.delete(m.name);
      reg.refused.delete(m.name);
      reg.modules.set(m.name, m);
    }
  }
  return changed;
}

// The order modules publish in: a module after the ones it names (requires, a routine's or manager's agent, a grant's
// connection, a contribution's point), names in order otherwise; a cycle falls back to name order.
const TIER_RANK: Record<Tier, number> = { official: 0, local: 1, "third-party": 2 };

function publishOrder(mods: LoadedModule[]): LoadedModule[] {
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

export type LoadOpts = {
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

export async function loadModules(store: Store, ws: WorkspaceId, dirs: ModuleDirs, o: LoadOpts): Promise<Registry> {
  const modules = new Map<string, LoadedModule>();
  const refused = new Map<string, string>();
  const kernel = new Set((await store.pool.query("select name from core.modules where workspace_id = $1 and digest = $2", [ws, KERNEL_DIGEST])).rows.map((r) => String(r.name)));
  // Reading a module touches only its own files, so any error there is that module's refusal; database failures
  // (publishing, provisioning) still stop the load, and a failed migration is already a refusal.
  const own = async (f: () => Promise<LoadedModule | Refused>): Promise<LoadedModule | Refused> => {
    try {
      return await f();
    } catch (err) {
      return { refused: err instanceof Error ? err.message : String(err) };
    }
  };
  const read = new Map<string, LoadedModule>();
  const folderOf = new Map<string, { dir: string; tier: Tier; digest: string }>();
  const parked = new Map<string, LoadedModule>();
  const refuse = async (name: string, tier: Tier, why: string, digest: string) => {
    refused.set(name, why);
    const m = read.get(name);
    if (m) parked.set(name, m);
    read.delete(name);
    // The kernel's row keeps its connections: the refusal is only reported.
    if (!kernel.has(name)) await refuseModule(store, ws, name, tier, why, digest);
  };
  for (const f of folders(dirs)) {
    const folder = f.dir.split("/").pop() ?? f.dir;
    const r = f.refused !== undefined ? { refused: f.refused } : await own(() => readModule(f.dir, f.tier, o.bundles, o.sandbox));
    const name = "refused" in r ? (f.pin ?? folder) : r.name;
    let why = "refused" in r ? r.refused : undefined;
    if (!why && "name" in r && f.pin !== undefined && r.name !== f.pin) why = `manifest name ${r.name} differs from its pin ${f.pin}`;
    if (!why && "name" in r && f.pin === undefined && r.name !== folder && f.tier !== "third-party") why = `manifest name ${r.name} differs from its folder ${folder}`;
    if (!why && kernel.has(name)) why = `the kernel's own connections use the name ${name}`;
    // A later folder claiming a name already taken, readable or not, is skipped: the first (official before local before
    // third-party) keeps it.
    if (read.has(name) || refused.has(name)) {
      console.error(`modhost: ${f.dir} is not loaded: another module is already named ${name}`);
      continue;
    }
    folderOf.set(name, { dir: f.dir, tier: f.tier, digest: "name" in r ? r.digest : folderDigest(f.dir) });
    if (why) await refuse(name, f.tier, why, "name" in r ? r.digest : sha256(f.dir || name));
    else if ("name" in r) read.set(name, r);
  }
  // A module whose switch is off is read (so switching it on needs no restart) but never published or run.
  const off = new Map<string, LoadedModule>();
  for (const r of await switches(store, ws)) {
    const m = read.get(r.name);
    if (r.enabled || !m) continue;
    off.set(r.name, m);
    read.delete(r.name);
    await store.tx((tx) => switchOff(tx, ws, r.name));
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
  // A module loaded before whose folder is gone is refused too, so its connections and tools show it.
  const { rows } = await store.pool.query("select name, tier from core.modules where workspace_id = $1 and state = 'loaded' and enabled and digest <> $2", [ws, KERNEL_DIGEST]);
  for (const row of rows) {
    const name = String(row.name);
    if (modules.has(name) || refused.has(name)) continue;
    refused.set(name, "its folder is gone");
    await refuseModule(store, ws, name, TierName.parse(row.tier), "its folder is gone");
  }
  // Grants seeded while a module that later refused was still in the load are retracted here.
  await store.tx(async (tx) => {
    await lockDeclarations(tx, ws);
    // A switched-off module's agents keep their grants: its agents still count here, its default grants for others don't.
    const kept = new Map<string, LoadedModule>(modules);
    for (const [n, m] of off) kept.set(n, { ...m, manifest: { ...m.manifest, default_grants: [] } });
    const settled = { tx, ws, all: kept, admitted: kept, settled: true };
    await seedGrants(settled, o.decl.seed);
    await refreshRecipes(settled);
  });
  // Read from the live map, so a published revision's connections are served at once.
  const ownerOf = (c: string) => {
    const m = [...modules.values()].find((x) => x.manifest.connections && Object.hasOwn(x.manifest.connections, c));
    return m && withSettings(m, o.settings);
  };
  return {
    ws,
    modules,
    refused,
    off,
    parked,
    folders: folderOf,
    attests: (c) => {
      const m = ownerOf(c);
      return m?.tier === "official" && m.manifest.connections?.[c]?.attests === true;
    },
    ownerOf,
  };
}
