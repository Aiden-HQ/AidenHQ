import { cpSync, existsSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseManifest, withLegacyLocalHeader, type Manifest } from "@aidenhq/core-sdk";
import YAML from "yaml";
import { z } from "zod";
import { createAgent, createTask } from "../work/index.ts";
import { LOCAL_ARCHIVE } from "../kinds/index.ts";
import { checkLocalModules } from "./check-local.ts";
import { listed } from "./idmap.ts";
import { isObj } from "./port-map.ts";
import { portModule, type Finding } from "./port-module.ts";
import { instanceDir, readJson, saveIfDiffers } from "./settings.ts";
import type { Counts, StepCtx } from "./step.ts";

// An install's own local modules (its instance repository's `modules/<name>/`), carried by the cutover (owner, 2026-12-07:
// every install's, not only ours). The codemod ports each legacy `module.yaml` to a protocol 2 `manifest.yaml` beside it in a
// scratch copy; the cutover verb commits those manifests to the instance repository, and the import pins each module that
// ports clean at that commit. A module that does not port clean stays off (never half-loaded), and the agent that builds
// agents gets one task to finish them. A module that already has its manifest (an instance ported by hand) is kept as it is.

/** `ported`: the codemod wrote a manifest that loads; `kept`: the instance had its manifest already and it loads; `needs_agent`: neither. */
export type LocalState = "ported" | "kept" | "needs_agent";
/** `written`: the codemod wrote its manifest.yaml in the scratch copy (never a hand-written one): what the cutover commits. */
export type LocalModule = { module: string; state: LocalState; written: boolean; findings: Finding[]; problems: string[]; apps: string[]; agents: string[] };

/** The staged copy's instance facts: the commit the local modules are pinned at, and the repository (owner/name) they come from. */
export const INSTANCE_SHA = "AIDENHQ_INSTANCE_SHA";
export const INSTANCE_REPO = "AIDENHQ_INSTANCE_REPO";

const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    // ignore: a path that does not exist is no link
    return false;
  }
};
const names = (o: unknown): string[] => (isObj(o) ? Object.keys(o) : []);
const appNames = (apps: unknown): string[] => (Array.isArray(apps) ? apps.flatMap((a) => (isObj(a) && typeof a.name === "string" ? [a.name] : [])) : names(apps));
const readYaml = (file: string): unknown => {
  try {
    return existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : undefined;
  } catch {
    // ignore: an unreadable file is the port's own finding
    return undefined;
  }
};

/**
 * A leftover `apps.yaml` (legacy compile still read one: scripts/compiler/apps-move.ts): each entry becomes an app of the local
 * module of its name, else `<name>-app` when an official module holds that name, in the scratch copy's module.yaml. Its
 * `share` and `panel` were the owner's settings, which legacy's compiled registry carries (apps.ts `legacyApps`).
 */
function moveAppsYaml(instance: string, modules: string, official: Set<string>): Map<string, string[]> {
  const added = new Map<string, string[]>();
  const file = join(instance, "apps.yaml");
  if (!existsSync(file)) return added;
  const parsed: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
  const list = isObj(parsed) && Array.isArray(parsed.apps) ? parsed.apps : [];
  for (const e of list) {
    if (!isObj(e) || typeof e.name !== "string" || !NAME.test(e.name)) continue;
    const name = [e.name, `${e.name}-app`].find((n) => !official.has(n)) ?? `${e.name}-app`;
    const at = join(modules, name, "module.yaml");
    // A linked folder or file would carry the write out of the scratch copy: that module is reported as a link instead.
    if (isLink(join(modules, name)) || isLink(at)) continue;
    const doc = existsSync(at) ? YAML.parseDocument(readFileSync(at, "utf8")) : new YAML.Document({ name, description: String(e.description ?? name) });
    const app = Object.fromEntries(Object.entries(e).flatMap(([k, v]): [string, unknown][] => (k === "share" || k === "panel" || k === "untrusted" ? [] : [[k === "repo" ? "own_repo" : k, v]])));
    app.isolation = e.untrusted === true ? "untrusted" : "trusted";
    if (!doc.has("apps")) doc.set("apps", doc.createNode([]));
    const apps = doc.get("apps");
    // A module whose own `apps` is not a list keeps it: its port reports that.
    if (!YAML.isSeq(apps)) continue;
    apps.add(doc.createNode(app));
    mkdirSync(join(modules, name), { recursive: true });
    writeFileSync(at, doc.toString({ lineWidth: 0 }));
    added.set(name, [...(added.get(name) ?? []), e.name]);
  }
  return added;
}

/**
 * Every local module of the instance checkout `instance`, ported into `<scratch>/modules/<name>/` (a copy: the checkout is
 * only read). `official`: the release's own modules folder, which a local module's agents, skills and sources may name.
 */
export function portLocalModules(instance: string, scratch: string, official: string): LocalModule[] {
  const from = join(instance, "modules");
  const to = join(scratch, "modules");
  // The scratch copy is a folder of its own: never the checkout, inside it, or one holding a port already.
  const [a, b] = [resolve(instance), resolve(scratch)];
  if (a === b || b.startsWith(a + sep) || a.startsWith(b + sep)) throw new Error(`the port's scratch folder ${scratch} overlaps the instance checkout ${instance}`);
  if (existsSync(to)) throw new Error(`${to} exists already: give the port an empty folder`);
  mkdirSync(to, { recursive: true });
  if (existsSync(from)) cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  const officialNames = new Set(existsSync(official) ? readdirSync(official) : []);
  const fromAppsYaml = moveAppsYaml(instance, to, officialNames);
  const out: LocalModule[] = [];
  for (const module of readdirSync(to).sort()) {
    const dir = join(to, module);
    if (!NAME.test(module)) continue;
    if (isLink(dir)) {
      out.push({ module, state: "needs_agent", written: false, findings: [{ level: "invalid", path: `modules/${module}`, line: undefined, message: "the module folder is a link", fix: "replace it with a real folder" }], problems: [], apps: [], agents: [] });
      continue;
    }
    const had = existsSync(join(dir, "manifest.yaml"));
    if (!had && !existsSync(join(dir, "module.yaml"))) continue;
    let state: LocalState = "kept";
    let findings: Finding[] = [];
    if (!had) {
      const r = portModule({ root: scratch, module, out: dir, tier: "local" });
      findings = r.findings;
      if (r.status === "refused") findings = [...findings, { level: "unmapped", path: "module.yaml", line: undefined, message: r.message, fix: "write manifest.yaml by hand" }];
      state = r.status === "refused" || findings.some((f) => f.level !== "note") ? "needs_agent" : "ported";
    }
    const legacy = readYaml(join(dir, "module.yaml"));
    const manifest = readYaml(join(dir, "manifest.yaml"));
    const src = isObj(manifest) ? manifest : isObj(legacy) ? legacy : {};
    // A hand-ported manifest is kept as it is: an apps.yaml app it doesn't declare would be lost, so the module needs an agent.
    const missing = had ? (fromAppsYaml.get(module) ?? []).filter((a) => !appNames(src.apps).includes(a)) : [];
    if (missing.length) {
      state = "needs_agent";
      // Named in its inventory (the report, the archive), never declared as runnable.
      src.apps = [...(Array.isArray(src.apps) ? src.apps : []), ...missing.map((name) => ({ name }))];
      findings = [...findings, { level: "todo", path: "apps", line: undefined, message: `apps.yaml declares ${missing.join(", ")}, which the hand-ported manifest.yaml does not`, fix: "add each to the manifest's apps" }];
    }
    out.push({ module, state, written: !had && existsSync(join(dir, "manifest.yaml")), findings, problems: [], apps: appNames(src.apps), agents: names(src.agents) });
  }
  // The modules checked together, as the loader reads them: one that names another's broken agent, skill or source fails too.
  for (const p of checkLocalModules(to, official).problems) {
    const m = out.find((x) => p.startsWith(`${x.module}: `));
    if (!m) continue;
    m.problems.push(p.slice(m.module.length + 2));
    m.state = "needs_agent";
  }
  return out;
}

/**
 * The instance as its HEAD commit holds it (its `modules/`, `agents/` and `apps.yaml`, unpacked into `into`), so the port reads
 * exactly what the cutover's commit builds on and pins, never an uncommitted edit; the checkout itself when it is not under git.
 */
export function instanceAtHead(instance: string, into: string): string {
  const git = (args: string[]) => Bun.spawnSync(["git", "-C", instance, ...args], { stdin: "ignore" });
  // Only the instance's own repository: a folder inside some other checkout is read as it is.
  const top = git(["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || realpathSync(top.stdout.toString().trim()) !== realpathSync(instance)) return instance;
  if (git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]).exitCode !== 0) return instance;
  const paths = ["modules", "agents", "apps.yaml"].filter((p) => git(["cat-file", "-e", `HEAD:${p}`]).exitCode === 0);
  mkdirSync(into, { recursive: true });
  if (!paths.length) return into;
  const tar = git(["archive", "--format=tar", "HEAD", "--", ...paths]);
  if (tar.exitCode !== 0) throw new Error(`reading the instance's HEAD failed: ${tar.stderr.toString().trim().slice(0, 300)}`);
  const x = Bun.spawnSync(["tar", "-x", "-C", into], { stdin: tar.stdout });
  if (x.exitCode !== 0) throw new Error(`unpacking the instance's HEAD failed: ${x.stderr.toString().trim().slice(0, 300)}`);
  return into;
}

/** One line per module for the dry run and the verb's log: "ports clean" or "needs an agent", with its apps. */
export function localLine(m: LocalModule): string {
  const apps = m.apps.length ? `; apps ${m.apps.join(", ")}` : "";
  if (m.state !== "needs_agent") return `local module ${m.module}: ${m.state === "kept" ? "already ported, kept" : "ports clean"}${apps}`;
  const why = [...m.findings.filter((f) => f.level !== "note").map((f) => `${f.level} ${f.path}: ${f.message}`), ...m.problems];
  return `local module ${m.module}: needs an agent (it stays off until its port is finished)${apps}: ${why.join("; ")}`;
}

// ---- the import step (final stage, before `settings`, so legacy's on or off for each pinned module is saved over it)

const ModulesJson = z.array(z.object({ name: z.string(), enabled: z.boolean() }));
/** The agent that builds agents finishes a port; without it, the chief of staff (who delegates). */
const BUILDER = "architect";
const BUILDER_MODULE = "agent-builder";
const CHIEF = "chief-of-staff";

const envOf = (root: string, key: string): string | undefined => {
  const file = join(root, ".env");
  const m = existsSync(file) ? new RegExp(`^\\s*${key}=(.*)$`, "m").exec(readFileSync(file, "utf8")) : null;
  return m?.[1]?.replace(/^["']|["']$/g, "").trim() || undefined;
};

/** The modules folder the release's official modules are read from. */
const officialDir = () => process.env.AIDENHQ_MODULES_DIR ?? new URL("../../modules/", import.meta.url).pathname;

/**
 * Pins each local module that ports clean at the instance commit the cutover verb made (its staged copy at that commit), on as
 * legacy ran it; lists the rest, which `localModulesTask` files one task for.
 */
export async function localModulesFinal(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const instance = instanceDir(ctx.src.root);
  if (!instance || (!existsSync(join(instance, "modules")) && !existsSync(join(instance, "apps.yaml")))) return counts;
  // The staged copy is read-only here: the port's scratch copy is the kernel's own.
  const scratch = mkdtempSync(join(tmpdir(), "local-port-"));
  const ported = portLocalModules(instance, scratch, officialDir());
  counts.legacy = ported.length;
  const sha = envOf(ctx.src.root, INSTANCE_SHA);
  const repo = envOf(ctx.src.root, INSTANCE_REPO);
  const legacyOn = new Map((readJson(join(ctx.src.root, "config/modules.json"), ModulesJson) ?? []).map((m) => [m.name, m.enabled]));
  const left: { m: LocalModule; why: string }[] = [];
  const pinned: { m: LocalModule; source: Source }[] = [];
  for (const m of ported) {
    if (m.state === "needs_agent") left.push({ m, why: "it does not port clean" });
    else if (!sha) left.push({ m, why: "the instance checkout is not a git repository, so there is no commit to pin it at" });
    else if (!repo) left.push({ m, why: "the instance repository's owner/name is not known (legacy's .env has no AIDENHQ_INSTANCE_REPO and its checkout no origin remote), so there is nothing to pin it to" });
    else if (!ctx.localPins) left.push({ m, why: "this kernel keeps no module pin store" });
    else {
      const got = ctx.localPins.place(m.module, { module: join(instance, "modules", m.module), rules: join(instance, "agents") });
      const source = "refused" in got ? undefined : { repo, path: `modules/${m.module}`, sha, digest: got.digest };
      // A module with services of its own starts only beside its containers, at a kernel start: the held kernel can't load it,
      // so its pin is saved off and it is named for the owner to switch on once the new core runs.
      const services = hasServices(join(scratch, "modules", m.module, "manifest.yaml"));
      const why = "refused" in got ? got.refused : await pin(ctx, m.module, source!, !services && (legacyOn.get(m.module) ?? true));
      if (why) left.push({ m, why });
      else if (services) left.push({ m, why: "it runs services of its own, which start only once the new core runs: its pin is saved, off, so switch it on then" });
      else pinned.push({ m, source: source! });
    }
  }
  // The held kernel starts no module on its own (its writers wait for the reopen): the saved pins are loaded now, as one load
  // pass, so the agents and tasks steps find these modules' agents and the tail finds their apps. One refused goes off again.
  if (pinned.length && ctx.localPins) {
    await ctx.localPins.load();
    for (const p of pinned) {
      const row = (await ctx.store.pool.query("select state, why, enabled from core.modules where workspace_id = $1 and name = $2", [ctx.ws, p.m.module])).rows[0];
      if (!row?.enabled || row.state === "loaded") counts.imported++;
      else {
        await saveIfDiffers(ctx, { kind: "module", module: p.m.module }, { on: false, source: p.source });
        left.push({ m: p.m, why: `it did not load: ${String(row.why ?? "no reason recorded")}` });
      }
    }
  }
  // An agent of a module that is not running now is kept under its own module, off: the agents step maps its legacy tasks onto
  // it, and the module takes it back (identity and history) once its port is finished and it loads.
  const on = new Set((await ctx.store.pool.query("select name from core.modules where workspace_id = $1 and enabled and state = 'loaded'", [ctx.ws])).rows.map((r) => String(r.name)));
  for (const m of ported) {
    if (on.has(m.module)) continue;
    const decl = readYaml(join(scratch, "modules", m.module, "manifest.yaml")) ?? readYaml(join(instance, "modules", m.module, "module.yaml"));
    const agents = isObj(decl) && isObj(decl.agents) ? decl.agents : {};
    for (const key of m.agents) {
      const a = agents[key];
      const name = isObj(a) && typeof a.name === "string" ? a.name : key;
      await ctx.store.tx(async (tx) => {
        if ((await tx.query("select 1 from core.agents where workspace_id = $1 and key = $2", [ctx.ws, key])).rowCount) return;
        await createAgent({ tx, ws: ctx.ws }, { key, name, model: "", module: m.module, enabled: false });
      });
    }
  }
  rmSync(scratch, { recursive: true, force: true });
  // A module an earlier pass left off that loads now is no longer listed, so the task step never asks for its port.
  await ctx.owner.pool.query("delete from cutover.report where workspace_id = $1 and kind = 'local_module' and not (ref = any($2))", [ctx.ws, left.map((l) => l.m.module)]);
  for (const { m, why } of left) {
    counts.dropped.needs_agent = (counts.dropped.needs_agent ?? 0) + 1;
    await ctx.owner.tx(async (tx) => {
      await listed(tx, ctx.ws, "final", { kind: "local_module", ref: m.module, why: `${why}${STAYS_OFF}` });
      for (const app of m.apps) await listed(tx, ctx.ws, "final", { kind: "app", ref: app, why: `not running yet: its local module ${m.module} stays off until its port is finished (${why})` });
    });
  }
  return counts;
}

const STAYS_OFF = ": it stays off, and a task asks for its port to be finished";

/**
 * The task for the local modules `localModulesFinal` left off, filed after the tasks step: legacy task numbers are kept, so a task
 * filed before them takes a number a legacy task still needs. Each module's steps come from a fresh port of the same checkout.
 */
export async function localModulesTask(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const rows = (await ctx.owner.pool.query("select ref, why from cutover.report where workspace_id = $1 and kind = 'local_module' order by ref", [ctx.ws])).rows;
  const instance = instanceDir(ctx.src.root);
  if (!rows.length || !instance) return counts;
  const scratch = mkdtempSync(join(tmpdir(), "local-port-"));
  try {
    const ported = new Map(portLocalModules(instance, scratch, officialDir()).map((m) => [m.module, m]));
    const left = rows.flatMap((r) => {
      const m = ported.get(String(r.ref));
      const why = String(r.why);
      return m ? [{ m, why: why.endsWith(STAYS_OFF) ? why.slice(0, -STAYS_OFF.length) : why }] : [];
    });
    const legacyOn = new Map((readJson(join(ctx.src.root, "config/modules.json"), ModulesJson) ?? []).map((m) => [m.name, m.enabled]));
    // The agent that builds agents, when legacy ran its module (settingsFinal applies that later in this stage).
    if (left.length) await fileTask(ctx, left, legacyOn.get(BUILDER_MODULE) !== false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return counts;
}

type Source = { repo: string; path: string; sha: string; digest: string };
const hasServices = (file: string): boolean => {
  const m = readYaml(file);
  return isObj(m) && isObj(m.services) && Object.keys(m.services).length > 0;
};

/** The module's pin saved as the owner's own settings save, as a reviewed instance change pins it (runtime `pinLocal`). */
async function pin(ctx: StepCtx, name: string, source: Source, on: boolean): Promise<string | undefined> {
  const { store, ws } = ctx;
  await store.pool.query("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'local', $3, 'refused', 'pinned: loading') on conflict do nothing", [ws, name, source.digest]);
  const tier = (await store.pool.query("select tier from core.modules where workspace_id = $1 and name = $2", [ws, name])).rows[0]?.tier;
  if (tier !== "local") return `the name ${name} is a ${String(tier)} module's in the new core`;
  const r = await saveIfDiffers(ctx, { kind: "module", module: name }, { on, source });
  return typeof r === "object" ? ("refused" in r ? r.refused : "the module could not be saved") : undefined;
}

const LOCAL_TASK = "import:local-modules";
/** One task for every local module left off, assigned to the agent that builds agents, keyed so a repeated stage files it once. */
async function fileTask(ctx: StepCtx, left: { m: LocalModule; why: string }[], builderOn: boolean): Promise<void> {
  if (!ctx.work) return;
  const work = ctx.work;
  const lines = left.map(({ m, why }) => {
    const steps = [...m.findings.filter((f) => f.level !== "note").map((f) => `  - ${f.level} at ${f.path}${f.line ? ` (module.yaml line ${f.line})` : ""}: ${f.message}. Fix: ${f.fix}.`), ...m.problems.map((p) => `  - ${p}`)];
    return [
      `- **${m.module}**: ${why}.${m.apps.length ? ` Its apps (${m.apps.join(", ")}) are not running yet.` : ""}`,
      ...steps,
      `  - Legacy data: the module's folder stays in the instance repository (modules/${m.module}/); its agents' memory and its apps' volume and secret names are kept on the server in ${LOCAL_ARCHIVE}/${m.module}/ under the AidenHQ data folder.`,
    ].join("\n");
  });
  const body = [
    "These local modules of the instance repository were not carried onto the new core as they are, so each stays off. Finish each module's port: write or fix its `modules/<name>/manifest.yaml` (protocol 2) beside its legacy `module.yaml` in the instance repository, then pin it at the new commit so it loads.",
    "",
    ...lines,
  ].join("\n").slice(0, 20_000);
  await ctx.store.tx(async (tx) => {
    const { rows } = await tx.query("select id, key from core.agents where workspace_id = $1 and key = any($2) and enabled", [ctx.ws, builderOn ? [BUILDER, CHIEF] : [CHIEF]]);
    const agent = (rows.find((r) => r.key === BUILDER) ?? rows.find((r) => r.key === CHIEF))?.id;
    if (!agent) return;
    const task = await createTask({ ...work, tx, ws: ctx.ws }, {
      title: `Finish porting ${left.length === 1 ? `local module ${left[0]?.m.module}` : `${left.length} local modules`} to the new core`,
      body,
      assignee: { agent },
      by: { kind: "system" },
      authority: "owner",
      effect: { key: LOCAL_TASK, item: LOCAL_TASK },
    });
    // The import's own task, as the archive's is: verification reads its input and its queued turn as owned by an obligation.
    await tx.query("insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id, payload) values ($1, $2, 'core', 'local-modules', 'imported', $3, '{}') on conflict do nothing", [ctx.ws, LOCAL_TASK, task]);
  });
}

/** The manifests of the ported modules that load (`ported` and `kept`), read from the scratch copy: the dry run's apps plan reads them beside the release's own. */
export function localManifests(scratch: string, ported: LocalModule[]): Manifest[] {
  return ported.flatMap((m) => {
    if (m.state === "needs_agent") return [];
    const p = parseManifest(withLegacyLocalHeader(readYaml(join(scratch, "modules", m.module, "manifest.yaml"))), "local");
    return p.ok ? [p.manifest] : [];
  });
}
