import { parseManifest, toolsOf, type Manifest, type Tier } from "@aidenhq/core-sdk";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { buildModule } from "./bundle.ts";
import { GIB, type Sandbox } from "./sandbox.ts";
import { reportModuleStatus, reportStatus } from "./status.ts";

export type LoadedModule = {
  name: string;
  tier: Tier;
  dir: string;
  digest: string;
  manifest: Manifest;
  later: Record<string, unknown>;
  // The bundled worker code, when the module has any.
  bundle?: string;
  // Named GraphQL query documents (`graphql/<name>.graphql`), checked to hold no mutation or subscription.
  graphql: Map<string, string>;
};
export type Registry = {
  ws: WorkspaceId;
  modules: Map<string, LoadedModule>;
  refused: Map<string, string>;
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

// A module's identity is its tree: every file's relative path and bytes, in order. A link anywhere refuses the module,
// so nothing the loader reads afterwards can lead outside its folder.
function digestOf(dir: string): string | Refused {
  if (!lstatSync(dir).isDirectory()) return { refused: "the module root is not a plain folder" };
  const h = createHash("sha256");
  const walk = (d: string): Refused | undefined => {
    for (const name of readdirSync(d).sort()) {
      if (name === "node_modules") continue;
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) return { refused: `${relative(dir, p)} is a link: a module holds plain files only` };
      if (st.isDirectory()) {
        const bad = walk(p);
        if (bad) return bad;
      } else if (st.isFile()) h.update(relative(dir, p)).update("\0").update(readFileSync(p)).update("\0");
      else return { refused: `${relative(dir, p)} is not a plain file` };
    }
    return undefined;
  };
  return walk(dir) ?? h.digest("hex");
}

// The top-level definitions of a GraphQL document, read by a lexer that knows strings, block strings and comments the
// way the vendor's parser does: only query operations and fragments pass.
function readOnlyQuery(doc: string): boolean {
  let depth = 0;
  let i = 0;
  let expectDefinition = true;
  while (i < doc.length) {
    const c = doc.charAt(i);
    if (c === "#") {
      while (i < doc.length && doc.charAt(i) !== "\n" && doc.charAt(i) !== "\r") i++;
    } else if (doc.startsWith('"""', i)) {
      // A block string ends at the first unescaped triple quote (`\"""` is an escaped one).
      let end = doc.indexOf('"""', i + 3);
      while (end > 0 && doc.charAt(end - 1) === "\\") end = doc.indexOf('"""', end + 1);
      if (end < 0) return false;
      i = end + 3;
    } else if (c === '"') {
      i++;
      while (i < doc.length && doc.charAt(i) !== '"') {
        if (doc.charAt(i) === "\\") i++;
        if (doc.charAt(i) === "\n") return false;
        i++;
      }
      if (i >= doc.length) return false;
      i++;
    } else if (c === "{" || c === "(" || c === "[") {
      if (depth === 0 && c === "{") expectDefinition = false;
      depth++;
      i++;
    } else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && c === "}") expectDefinition = true;
      i++;
    } else if (/[_A-Za-z]/.test(c)) {
      let j = i;
      while (j < doc.length && /[_0-9A-Za-z]/.test(doc.charAt(j))) j++;
      const word = doc.slice(i, j);
      if (depth === 0 && expectDefinition) {
        if (word !== "query" && word !== "fragment") return false;
        expectDefinition = false;
      }
      i = j;
    } else i++;
  }
  return depth === 0;
}

function graphqlOf(dir: string, m: Manifest): Map<string, string> | Refused {
  const out = new Map<string, string>();
  for (const post of m.http?.read_posts ?? []) {
    for (const name of post.graphql ?? []) {
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return { refused: `graphql document ${name}: use letters, digits, - and _` };
      const file = join(dir, "graphql", `${name}.graphql`);
      if (!existsSync(file)) return { refused: `graphql document ${name}: add graphql/${name}.graphql` };
      const doc = readFileSync(file, "utf8");
      if (!readOnlyQuery(doc)) return { refused: `graphql document ${name} holds a mutation or subscription: writes go through a plan` };
      out.set(name, doc);
    }
  }
  return out;
}

// Official and local code is built in the kernel; third-party code is built inside its own sandbox (no network, its
// source read-only, one writable staging folder), so a build-time macro reaches nothing. A bundle is cached under the
// module's digest and the SDK and builder it was built with; only the kernel writes the cache.
async function bundleOf(m: { name: string; tier: Tier; dir: string; digest: string; entry: string }, b: Bundles, sandbox: Sandbox | { unavailable: string }): Promise<string | Refused> {
  if ("unavailable" in sandbox) return { refused: `sandbox unavailable: ${sandbox.unavailable}` };
  if (m.tier === "third-party" && !sandbox.untrustedOk) return { refused: "third-party module code runs only in the Linux sandbox" };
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
    ...children(dirs.local).map((dir) => ({ dir, tier: "local" as const })),
    ...(dirs.thirdParty ?? []).map((dir) => ({ dir, tier: "third-party" as const })),
    ...(dirs.pinned ?? []).map((p) => ("refused" in p ? { dir: "", tier: p.tier, pin: p.name, refused: p.refused } : { dir: p.dir, tier: p.tier, pin: p.name })),
  ];
}

const transportStatus = (t: Manifest["connections"] extends Record<string, infer C> | undefined ? C : never): "connected" | "needs_connect" => {
  if (t.transport.kind === "worker") return "connected";
  if ((t.transport.kind === "mcp" || t.transport.kind === "http") && t.transport.auth === "none") return "connected";
  return "needs_connect";
};

// One transaction per module revision: refuse a connection another module owns, then write this revision's module,
// connection and tool rows and retract the ones it no longer declares. Task 7b extends the same transaction with every
// other declaration; no grant is written here.
class Taken extends Error {
  constructor(connection: string) {
    super(`connection ${connection} belongs to another module`);
  }
}

export async function publishModule(store: Store, ws: WorkspaceId, m: LoadedModule): Promise<{ ok: true } | Refused> {
  try {
    return await publishTx(store, ws, m);
  } catch (err) {
    if (err instanceof Taken) return { refused: err.message };
    throw err;
  }
}

function publishTx(store: Store, ws: WorkspaceId, m: LoadedModule): Promise<{ ok: true } | Refused> {
  return store.tx(async (tx) => {
    const declared = Object.entries(m.manifest.connections ?? {});
    const names = declared.map(([n]) => n);
    const taken = await tx.query("select name, module from core.connections where workspace_id = $1 and name = any($2) and module <> $3", [ws, names, m.name]);
    if (taken.rows[0]) return { refused: `connection ${String(taken.rows[0].name)} belongs to module ${String(taken.rows[0].module)}` };
    await upsertModule(tx, ws, m.name, { tier: m.tier, digest: m.digest, why: null, later: m.later });
    for (const [name, c] of declared) {
      // Ownership is the upsert's own condition, so a racing publisher of the same name loses here, not silently.
      // A problem the loader set (a refusal, hanging) clears with a good revision; an owner's `disabled` stays.
      const up = await tx.query(
        `insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, $4, $5)
         on conflict (workspace_id, name) do update set transport = excluded.transport
         where core.connections.module = excluded.module
         returning (xmax = 0) as created, status`,
        [ws, name, m.name, JSON.stringify(c.transport), transportStatus(c)],
      );
      if (!up.rowCount) throw new Taken(name);
      if (up.rows[0]?.status === "problem") await reportStatus(tx, ws, name, { status: transportStatus(c) });
      // A connection (re)created here starts ungranted: grants left from a module that gave the name up never carry over.
      if (up.rows[0]?.created === true) await tx.query("delete from core.grants where workspace_id = $1 and connection = $2", [ws, name]);
      const tools = toolsOf(c);
      for (const t of tools) {
        // A `${settings.x}` review resolves through live settings (phase 5); until then it is the strictest, never weaker.
        const review = t.review === "none" ? "none" : t.review === "ai" ? "ai" : "owner";
        await tx.query(
          `insert into core.tools (workspace_id, connection, tool, access, signs, review, sends) values ($1, $2, $3, $4, $5, $6, $7)
           on conflict (workspace_id, connection, tool) do update set access = excluded.access, signs = excluded.signs, review = excluded.review, sends = excluded.sends`,
          [ws, name, t.tool, t.access, t.signs, review, Object.hasOwn(c.sends, t.tool) ? JSON.stringify(c.sends[t.tool]) : null],
        );
      }
      await tx.query("delete from core.tools where workspace_id = $1 and connection = $2 and not (tool = any($3))", [ws, name, tools.map((t) => t.tool)]);
    }
    const stale = await tx.query("delete from core.connections where workspace_id = $1 and module = $2 and not (name = any($3)) returning name", [ws, m.name, names]);
    if (stale.rows.length) await tx.query("delete from core.tools where workspace_id = $1 and connection = any($2)", [ws, stale.rows.map((r) => String(r.name))]);
    return { ok: true };
  });
}

async function upsertModule(tx: Tx, ws: WorkspaceId, name: string, r: { tier: Tier; digest: string; why: string | null; later: Record<string, unknown> }) {
  await tx.query(
    `insert into core.modules (workspace_id, name, tier, digest, state, why, later) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (workspace_id, name) do update set tier = excluded.tier, digest = excluded.digest, state = excluded.state, why = excluded.why, later = excluded.later, loaded_at = now()`,
    [ws, name, r.tier, r.digest, r.why === null ? "loaded" : "refused", r.why, JSON.stringify(r.later)],
  );
}

// A refused module keeps its row with the reason; its connections show the problem (an owner's `disabled` stays) and
// its tools are retracted, so nothing still recorded reaches a module that no longer runs. A good revision writes them
// again. The others load on.
async function refuseModule(store: Store, ws: WorkspaceId, name: string, tier: Tier, why: string, digest = "") {
  await store.tx(async (tx) => {
    await upsertModule(tx, ws, name, { tier, digest, why, later: {} });
    await reportModuleStatus(tx, ws, name, { status: "problem", problem: `module refused: ${why}` });
    await tx.query("delete from core.tools t using core.connections c where c.workspace_id = $1 and c.module = $2 and t.workspace_id = c.workspace_id and t.connection = c.name", [ws, name]);
  });
}

// The kernel's own connections (the model providers) hang off a module row that has no folder: its digest marks it, so
// the loader never takes it for a module whose folder is gone.
export const KERNEL_DIGEST = "kernel";
export async function seedKernelModule(store: Store, ws: WorkspaceId, name: string, connections: readonly string[]): Promise<void> {
  await store.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', $3, 'loaded') on conflict do nothing", [ws, name, KERNEL_DIGEST]);
    for (const c of connections) {
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{\"kind\":\"kernel\"}', 'needs_connect') on conflict do nothing", [ws, c, name]);
    }
  });
}

async function isOff(store: Store, ws: WorkspaceId, name: string): Promise<boolean> {
  const { rows } = await store.pool.query("select enabled from core.modules where workspace_id = $1 and name = $2", [ws, name]);
  return rows[0]?.enabled === false;
}

// Validates every manifest; one module's failure is its own status row and never stops the others.
export async function loadModules(
  store: Store,
  ws: WorkspaceId,
  dirs: ModuleDirs,
  o: { bundles: Bundles; sandbox: Sandbox | { unavailable: string }; prepare?(m: LoadedModule): Promise<{ ok: true } | Refused> },
): Promise<Registry> {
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
  for (const f of folders(dirs)) {
    const folder = f.dir.split("/").pop() ?? f.dir;
    const r = f.refused !== undefined ? { refused: f.refused } : await own(() => readModule(f.dir, f.tier, o.bundles, o.sandbox));
    const name = "refused" in r ? (f.pin ?? folder) : r.name;
    let why = "refused" in r ? r.refused : undefined;
    if (!why && "name" in r && f.pin !== undefined && r.name !== f.pin) why = `manifest name ${r.name} differs from its pin ${f.pin}`;
    if (!why && "name" in r && f.pin === undefined && r.name !== folder && f.tier !== "third-party") why = `manifest name ${r.name} differs from its folder ${folder}`;
    if (!why && (modules.has(name) || refused.has(name))) why = `another module is already named ${name}`;
    if (!why && kernel.has(name)) why = `the kernel's own connections use the name ${name}`;
    // A module turned off (the settings `module` subject) is not started; its tools are retracted below.
    if (!why && "name" in r && (await isOff(store, ws, name))) continue;
    if (!why && "name" in r) {
      const pub = await publishModule(store, ws, r);
      const prep = "refused" in pub ? pub : o.prepare ? await o.prepare(r) : { ok: true as const };
      if ("refused" in prep) why = prep.refused;
      else modules.set(name, r);
    }
    if (why) {
      refused.set(name, why);
      // The kernel's row keeps its connections: the refusal is only reported.
      if (!modules.has(name) && !kernel.has(name)) await refuseModule(store, ws, name, f.tier, why, "name" in r ? r.digest : sha256(f.dir || name));
    }
  }
  // Nothing still recorded reaches a module that is off, wherever its folder is.
  await store.pool.query(
    "delete from core.tools t using core.connections c, core.modules m where m.workspace_id = $1 and not m.enabled and c.workspace_id = m.workspace_id and c.module = m.name and t.workspace_id = c.workspace_id and t.connection = c.name",
    [ws],
  );
  // A module loaded before whose folder is gone is refused too, so its connections and tools show it.
  const { rows } = await store.pool.query("select name, tier from core.modules where workspace_id = $1 and state = 'loaded' and enabled and digest <> $2", [ws, KERNEL_DIGEST]);
  for (const row of rows) {
    const name = String(row.name);
    if (modules.has(name) || refused.has(name)) continue;
    refused.set(name, "its folder is gone");
    await refuseModule(store, ws, name, TierName.parse(row.tier), "its folder is gone");
  }
  const owners = new Map<string, LoadedModule>();
  for (const m of modules.values()) for (const c of Object.keys(m.manifest.connections ?? {})) owners.set(c, m);
  return {
    ws,
    modules,
    refused,
    attests: (c) => {
      const m = owners.get(c);
      return m?.tier === "official" && m.manifest.connections?.[c]?.attests === true;
    },
    ownerOf: (c) => owners.get(c),
  };
}
