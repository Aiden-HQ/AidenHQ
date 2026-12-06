import { z } from "zod";
import type { TreeEntry, WorkspaceId } from "../kinds/index.ts";
import { SECRET_SHAPES } from "../memory/index.ts";
import type { Store } from "../store/index.ts";
import type { Vault } from "./moddb.ts";
import { treeDigest, type LoadedModule } from "./registry.ts";
import { HostRefused, type HostFn, type LiveCall } from "./workers.ts";

// Sharing a local module (ported from kernel/src/module-share.ts): its protocol 2 package at the commit the install
// pins, read and scanned here in the kernel, so no file reaches a worker before the scan has passed it. Memory, the owner
// profile, secrets and setting values are not module files; the scan is the backstop for text that copied one in.

/** The kernel's read of a repository folder at one commit (the instance repo's git cache: sandbox `gitCache.tree`). */
export type RepoTrees = { tree(repo: string, sha: string, dir: string): Promise<TreeEntry[] | undefined> };
/**
 * A marketplace's default-branch head, read by the pinned marketplace fetch (phase 5): only its `advisories.json`
 * (undefined when it has none; a throw when it can't be read) and whether one commit descends from another.
 */
export type MarketplaceHeads = {
  advisories(url: string): Promise<string | undefined>;
  isAncestor(url: string, commit: string, of: string): Promise<boolean>;
};

type FindingRule = "secret-value" | "setting-value" | "memory-fact" | "profile-fact" | "secret-shaped" | "local-reference" | "symlink" | "too-big" | "not-portable";
// A finding names the file and the rule, never the value or the file's text.
export type Finding = { file: string; rule: FindingRule; detail: string };
/** What never leaves the instance, as the scan compares it. */
export type Sensitive = {
  secrets: string[];
  settings: { key: string; value: unknown }[];
  facts: string[];
  profile: string;
  // The instance's other local modules, with the agents they declare, and the instance repo (owner/name).
  others: { name: string; agents: string[] }[];
  repo: string;
};
export type Exported = { findings: Finding[] } | { files: { path: string; text: string }[]; digest: string };

/** The bounds of a shared or proposed module: the code hosts' own for one change. */
export const MODULE_LIMITS = { files: 200, total: 800_000 };
const NAMES = "(file names)";
const PORTABLE = /^(?!.*(^|\/)\.{1,2}(\/|$))[\w.-]+(\/[\w.-]+)*$/;

// A value as it may be written down: plain, base64 and URL-encoded.
const forms = (v: string) => [v, Buffer.from(v).toString("base64").replace(/=+$/, ""), encodeURIComponent(v)];
const scalars = (v: unknown): string[] => (v === null || v === undefined ? [] : typeof v === "object" ? Object.values(v).flatMap(scalars) : [String(v)]);
const longEnough = (list: string[], min: number) => [...new Set(list.map((v) => v.trim()).filter((v) => v.length >= min))];
// A vault file whole, and each value inside one: a JSON credential's string values, else each line's value.
const leaves = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(leaves) : []);
function inside(s: string): string[] {
  try {
    return leaves(JSON.parse(s));
  } catch {
    return s.split("\n").map((l) => l.trim().replace(/^(?:export\s+)?[\w.-]+\s*=\s*/, "").replace(/^(["'])(.*)\1$/, "$2"));
  }
}

const Named = z.looseObject({ skills: z.array(z.string()).optional(), reports_to: z.string().optional() });
const ManifestRefs = z.looseObject({
  agents: z.record(z.string(), Named).optional(),
  routines: z.record(z.string(), z.looseObject({ agent: z.string().optional() })).optional(),
});

/** The protocol 2 package of `module` from its folder's entries, or every reason it can't be shared. */
export function exportTree(module: string, entries: TreeEntry[], s: Sensitive): Exported {
  const secrets = longEnough(s.secrets.flatMap((v) => [v, ...inside(v)]), 6).flatMap(forms);
  const settings = s.settings.flatMap(({ key, value }) => longEnough(scalars(value), 6).flatMap((v) => forms(v).map((f) => [key, f] as const)));
  const facts = longEnough(s.facts, 20);
  const profile = longEnough(s.profile.split("\n").map((l) => l.replace(/^\s*(?:[-*>#]+\s*)+/, "")), 20);
  const otherPaths = s.others.map((o) => `modules/${o.name}/`);
  const repo = s.repo.toLowerCase();

  const kept = entries.filter((e) => !e.path.split("/").includes("node_modules"));
  const scan = (file: string, text: string): Finding[] => {
    const out: Finding[] = [];
    if (secrets.some((v) => text.includes(v))) out.push({ file, rule: "secret-value", detail: "a vault secret's value" });
    for (const [key] of settings.filter(([, v]) => text.includes(v))) out.push({ file, rule: "setting-value", detail: `the value of the setting ${key}` });
    if (facts.some((f) => text.includes(f))) out.push({ file, rule: "memory-fact", detail: "a fact from an agent's memory" });
    if (profile.some((l) => text.includes(l))) out.push({ file, rule: "profile-fact", detail: "a line of the owner's profile" });
    if (SECRET_SHAPES.test(text)) out.push({ file, rule: "secret-shaped", detail: "text shaped like a token or key" });
    const ref = otherPaths.find((p) => text.includes(p)) ?? (repo && text.toLowerCase().includes(repo) ? s.repo : undefined);
    if (ref) out.push({ file, rule: "local-reference", detail: `it names ${ref}, which is this instance's` });
    return out;
  };
  // A name can carry a value its text doesn't: then no other finding names a file either.
  const named = scan(NAMES, kept.map((e) => e.path).join("\n"));
  if (named.length) return { findings: named };

  const findings: Finding[] = [];
  const files: { path: string; text: string; bytes: Buffer }[] = [];
  for (const e of kept) {
    if (e.mode === "120000") findings.push({ file: e.path, rule: "symlink", detail: "a link: share the file itself" });
    else if (!PORTABLE.test(e.path)) findings.push({ file: NAMES, rule: "not-portable", detail: "a file name a share can't carry: letters, digits, . _ - and / only" });
    else if (!e.bytes) findings.push({ file: e.path, rule: "not-portable", detail: "not a regular file (a submodule)" });
    else {
      const text = e.bytes.toString("utf8");
      // Text that doesn't round-trip as UTF-8 would publish other bytes than the module's.
      if (e.bytes.includes(0) || !Buffer.from(text, "utf8").equals(e.bytes)) findings.push({ file: e.path, rule: "not-portable", detail: "a binary file: a share carries text files only" });
      else files.push({ path: e.path, text, bytes: e.bytes });
    }
  }
  const manifest = files.find((f) => f.path === "manifest.yaml");
  if (!manifest) findings.push({ file: "manifest.yaml", rule: "not-portable", detail: "a shared module is a protocol 2 module: add its manifest.yaml" });
  const total = files.reduce((n, f) => n + f.text.length, 0);
  if (files.length > MODULE_LIMITS.files || total > MODULE_LIMITS.total) {
    findings.push({ file: "", rule: "too-big", detail: `${files.length} files, ${total} characters: a shared module is at most ${MODULE_LIMITS.files} files and ${MODULE_LIMITS.total} characters` });
  }
  // What only this instance holds: a skill, a manager or a routine's agent from another of its local modules.
  if (manifest) {
    let raw: unknown;
    try {
      raw = Bun.YAML.parse(manifest.text);
    } catch {
      raw = undefined;
    }
    const m = ManifestRefs.safeParse(raw);
    const ownerOf = (agent: string) => s.others.find((o) => o.agents.includes(agent))?.name;
    const local = (what: string, other: string | undefined) => {
      if (other) findings.push({ file: "manifest.yaml", rule: "local-reference", detail: `${what}, from this instance's ${other} module: share it inside this module, or drop it` });
    };
    for (const [key, a] of Object.entries(m.data?.agents ?? {})) {
      for (const skill of a.skills ?? []) local(`agent ${key} uses skill ${skill}`, s.others.find((o) => skill.startsWith(`${o.name}.`))?.name);
      if (a.reports_to) local(`agent ${key} reports to ${a.reports_to}`, ownerOf(a.reports_to));
    }
    for (const [key, r] of Object.entries(m.data?.routines ?? {})) if (r.agent) local(`routine ${key} runs as ${r.agent}`, ownerOf(r.agent));
  }
  for (const f of files) findings.push(...scan(f.path, f.text));
  const unique = [...new Map(findings.map((f) => [`${f.file}|${f.rule}|${f.detail}`, f])).values()];
  if (unique.length) return { findings: unique };
  return { files: files.map((f) => ({ path: f.path, text: f.text })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), digest: `sha256:${treeDigest(files)}` };
}

const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const NAME = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const LocalSource = z.looseObject({ repo: z.string(), path: z.string(), sha: SHA });
const MarketSource = z.looseObject({ marketplace: z.string(), sha: SHA });
const refuse = (why: string): never => {
  throw new HostRefused(why);
};
const VAULT_VALUE_MAX = 1_048_576;

type ShareDeps = { store: Store; ws: WorkspaceId; vault: Vault; repos?: RepoTrees; marketplaces?: MarketplaceHeads };

// What the scan compares, read now: every vault value, the values the owner set, live memory facts and the profile.
async function sensitive(d: ShareDeps, module: string, repo: string): Promise<Sensitive> {
  const secrets = d.vault.list().flatMap((name) => {
    const v = d.vault.get(name);
    return v !== undefined && v.length <= VAULT_VALUE_MAX ? [v] : [];
  });
  const q = (sql: string) => d.store.pool.query(sql, [d.ws]).then((r) => r.rows);
  const settings = await q("select key, value from core.settings where workspace_id = $1");
  const facts = await q("select fact from core.memory where workspace_id = $1 and forgotten_at is null");
  const others = await q(
    "select m.name, coalesce(array_agg(a.key) filter (where a.key is not null), '{}') as agents from core.modules m left join core.agents a on a.workspace_id = m.workspace_id and a.module = m.name where m.workspace_id = $1 and m.tier = 'local' group by m.name",
  );
  const profile = settings.find((r) => r.key === "owner_profile")?.value;
  return {
    secrets,
    settings: settings.filter((r) => r.key !== "owner_profile").map((r) => ({ key: String(r.key), value: r.value })),
    facts: facts.map((r) => String(r.fact)),
    profile: typeof profile === "string" ? profile : "",
    others: others.filter((r) => r.name !== module).map((r) => ({ name: String(r.name), agents: z.array(z.string()).parse(r.agents) })),
    repo,
  };
}

/** The library's host functions, declared only by a module with `hub: true` (product-only). */
export function shareFns(d: ShareDeps): Map<string, HostFn> {
  const fns = new Map<string, HostFn>();
  const add = <S extends z.ZodType>(name: string, args: S, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>) =>
    fns.set(name, { args, declared: (m: LoadedModule) => m.manifest.hub === true, run: (call, a) => run(call, args.parse(a)) });

  // A local module's package at the commit the install pins (never a commit the worker names), or the scan's findings.
  add("share.export", z.strictObject({ module: NAME, sha: SHA.optional() }), async (_call, a) => {
    const { rows } = await d.store.pool.query("select tier, source from core.modules where workspace_id = $1 and name = $2", [d.ws, a.module]);
    if (rows[0]?.tier !== "local") refuse(`${a.module} is not a local module: only the instance's own modules are shared`);
    const pin = LocalSource.safeParse(rows[0]?.source);
    if (!pin.success) return refuse(`${a.module} runs from no pinned instance commit yet`);
    if (a.sha !== undefined && a.sha !== pin.data.sha) refuse(`${a.module} is pinned at ${pin.data.sha.slice(0, 12)}, not ${a.sha.slice(0, 12)}: preview the pinned commit`);
    const repos = d.repos ?? refuse("the instance repository is not readable on this install");
    const entries = (await repos.tree(pin.data.repo, pin.data.sha, pin.data.path)) ?? refuse(`${pin.data.path} is not in the instance repository at ${pin.data.sha.slice(0, 12)}`);
    const r = exportTree(a.module, entries, await sensitive(d, a.module, pin.data.repo));
    return { module: a.module, sha: pin.data.sha, ...r };
  });

  // Each marketplace the owner saved, with the modules installed from it at their pins and its head's advisories file:
  // `file: null` with `unread` when the head can't be read, so a failed read never shows as clear.
  add("advisories.read", z.strictObject({}), async () => {
    const markets = (await d.store.pool.query("select name, url from core.marketplaces where workspace_id = $1 order by name", [d.ws])).rows;
    const mods = (await d.store.pool.query("select name, source from core.modules where workspace_id = $1 and tier = 'third-party' and enabled", [d.ws])).rows;
    const out = [];
    for (const m of markets) {
      const installed: Record<string, string> = {};
      for (const r of mods) {
        const src = MarketSource.safeParse(r.source);
        if (src.success && src.data.marketplace === m.name) installed[String(r.name)] = src.data.sha;
      }
      if (!d.marketplaces) {
        out.push({ marketplace: String(m.name), installed, file: null, unread: "marketplace heads are not readable on this install yet" });
        continue;
      }
      try {
        out.push({ marketplace: String(m.name), installed, file: (await d.marketplaces.advisories(String(m.url))) ?? "" });
      } catch (err) {
        out.push({ marketplace: String(m.name), installed, file: null, unread: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
      }
    }
    return out;
  });

  add("marketplace.ancestor", z.strictObject({ marketplace: NAME, commit: SHA, of: SHA }), async (_call, a) => {
    const { rows } = await d.store.pool.query("select url from core.marketplaces where workspace_id = $1 and name = $2", [d.ws, a.marketplace]);
    const url = rows[0]?.url ?? refuse(`no marketplace ${a.marketplace}`);
    const heads = d.marketplaces ?? refuse("marketplace heads are not readable on this install yet");
    return heads.isAncestor(String(url), a.commit, a.of);
  });
  return fns;
}
