import { HostFns, parseManifest, withLegacyLocalHeader } from "@aidenhq/core-sdk";
import { z } from "zod";
import { isMap, type TreeEntry, type WorkspaceId } from "../kinds/index.ts";
import { SECRET_SHAPES } from "../memory/index.ts";
import type { Store } from "../store/index.ts";
import type { Vault } from "./moddb.ts";
import { ruleKeys } from "./fetch.ts";
import { treeDigest, type LoadedModule } from "./registry.ts";
import { HostRefused, type HostFn, type LiveCall } from "./workers.ts";
import { errText } from "../kinds/index.ts";

// Sharing a local module: its protocol 2 package at the commit the install
// pins, read and scanned here in the kernel, so no file reaches a worker before the scan has passed it. Memory, the owner
// profile, secrets and setting values are not module files; the scan is the backstop for text that copied one in.

/** The kernel's read of a repository folder at one commit (the instance repo's git cache: sandbox `gitCache.tree`). */
export type RepoTrees = { tree(repo: string, sha: string, dir: string, maxBytes: number): Promise<TreeEntry[] | undefined> };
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
type Exported = { findings: Finding[] } | { files: { path: string; text: string }[]; digest: string };

// A share travels in tool replies: the files' text in one (1 MiB over the worker channel) and their paths in one the agent loop
// cuts at 16,000 characters, so both are bounded. READ_MAX is the most read from git into memory to find that out, past which
// nothing is loaded and the folder is too big.
const SHARE_MAX = { files: 200, total: 800_000 };
export const READ_MAX = SHARE_MAX.total * 4;
const NAMES = "(file names)";
// The key a saved marketplace's values are scanned under (no setting key has a space).
const MARKETPLACE = "saved marketplace";
// What a protocol 2 package holds: its manifest, the worker's package files, and these folders.
const PACKAGE_FILES = ["manifest.yaml", "package.json", "bun.lock", "README.md", "LICENSE"];
const PACKAGE_DIRS = ["agents", "skills", "prompts", "src", "migrations", "pages", "points", "graphql", "kits"];
const PORTABLE = /^(?!.*(^|\/)\.{1,2}(\/|$))[\w.-]+(\/[\w.-]+)*$/;

// A value as it may be written down: plain, base64, URL-encoded and form-encoded.
// A value as it may be written down: plain, base64, URL-encoded, form-encoded and inside a JSON string.
const forms = (v: string) => [...new Set([v, Buffer.from(v).toString("base64").replace(/=+$/, ""), encodeURIComponent(v), encodeURIComponent(v).replace(/%20/g, "+"), new URLSearchParams({ v }).toString().slice(2), JSON.stringify(v).slice(1, -1)])];
// Every leaf of a setting's value, as text, and every key inside it (a map keyed by addresses holds values in its keys).
const scalars = (v: unknown): string[] =>
  v === null || v === undefined ? [] : Array.isArray(v) ? v.flatMap(scalars) : typeof v === "object" ? Object.values(v).flatMap(scalars) : [String(v)];
const keysOf = (v: unknown): string[] =>
  v === null || typeof v !== "object" ? [] : Array.isArray(v) ? v.flatMap(keysOf) : Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]);
// A line as prose holds it: trimmed, without list or quote marks.
const bare = (l: string) => l.replace(/^\s*(?:[-*>#]+\s*)+/, "").trim();
const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// What the scan looks for: a long value anywhere; a short one only as a whole token or line, so a PIN or a short fact
// is caught without every common word tripping it. Under `floor` characters a value can't be told from ordinary text.
type Needle = { v: string; short?: "token" | "line" };
const needles = (values: string[], long: number, short: "token" | "line", floor = 3): Needle[] =>
  [...new Set(values.map((v) => v.trim()).filter((v) => v.length >= floor))].map((v) => (v.length >= long ? { v } : { v, short }));
function found(text: string, n: Needle): boolean {
  if (!n.short) return text.includes(n.v);
  if (n.short === "line") return text.split("\n").some((l) => bare(l) === n.v);
  return new RegExp(`(?<![A-Za-z0-9])${escape(n.v)}(?![A-Za-z0-9])`).test(text);
}
const withForms = (list: Needle[]): Needle[] => list.flatMap((n) => forms(n.v).map((v) => ({ ...n, v })));
// The values inside a vault file, each with the name it sits under: a JSON credential's string fields, else each line
// of an env-style file. A field named like a secret is scanned for at any length; the rest (a token type, an account
// name, a scope) only when long enough to be a value of its own, so "Bearer" in a handbook is no finding.
const SECRET_NAME = /(token|secret|password|passwd|pass|key|pin|cookie|session|credential)s?$/i;
const fields = (v: unknown, name = ""): [string, string][] =>
  typeof v === "string" || typeof v === "number" ? [[name, String(v)]] : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => fields(x, k)) : [];
function inside(s: string): [string, string][] {
  try {
    return fields(JSON.parse(s));
  } catch {
    return s.split("\n").map((l) => {
      const m = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(l);
      return m ? [m[1] ?? "", (m[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2")] : ["", l.trim()];
    });
  }
}

/** The protocol 2 package of `module` from its folder's entries, or every reason it can't be shared. */
function exportTree(module: string, entries: TreeEntry[], s: Sensitive): Exported {
  const within = s.secrets.flatMap(inside);
  const secrets = withForms([
    ...needles([...s.secrets, ...within.filter(([k]) => SECRET_NAME.test(k)).map(([, v]) => v)], 6, "token"),
    ...needles(within.filter(([k]) => !SECRET_NAME.test(k)).map(([, v]) => v), 12, "token").filter((n) => !n.short),
  ]);
  // A key counts like a value unless it is shaped like a field name (lowercase words and underscores).
  const settings = s.settings.flatMap(({ key, value }) =>
    withForms(needles([...scalars(value), ...keysOf(value).filter((k) => !/^[a-z][a-z_]*$/.test(k))], 6, "token", 4)).map((n) => [key, n] as const),
  );
  const facts = needles(s.facts.map(bare), 20, "line");
  const profile = needles(s.profile.split("\n").map(bare), 20, "line");
  const otherPaths = s.others.map((o) => `modules/${o.name}/`);
  const repo = s.repo.toLowerCase();

  // A proposal's PLAN.md (sandbox/propose.ts) is the instance's record of why, not part of the package.
  const kept = entries.filter((e) => !e.path.split("/").includes("node_modules") && e.path !== "PLAN.md");
  const scan = (file: string, text: string): Finding[] => {
    const out: Finding[] = [];
    if (secrets.some((n) => found(text, n))) out.push({ file, rule: "secret-value", detail: "a vault secret's value" });
    for (const key of new Set(settings.filter(([, n]) => found(text, n)).map(([k]) => k))) out.push({ file, rule: "setting-value", detail: key === MARKETPLACE ? "a saved marketplace's address or pin" : `the value of the setting ${key}` });
    if (facts.some((n) => found(text, n))) out.push({ file, rule: "memory-fact", detail: "a fact from an agent's memory" });
    if (profile.some((n) => found(text, n))) out.push({ file, rule: "profile-fact", detail: "a line of the owner's profile" });
    if (SECRET_SHAPES.test(text)) out.push({ file, rule: "secret-shaped", detail: "text shaped like a token or key" });
    if (otherPaths.some((p) => text.includes(p))) out.push({ file, rule: "local-reference", detail: "it names another of this instance's modules" });
    if (repo && text.toLowerCase().includes(repo)) out.push({ file, rule: "local-reference", detail: "it names this instance's repository" });
    return out;
  };
  // A name can carry a value its text doesn't: then no other finding names a file either.
  const named = scan(NAMES, kept.map((e) => e.path).join("\n"));
  if (named.length) return { findings: named };

  const findings: Finding[] = [];
  const files: { path: string; text: string; bytes: Buffer }[] = [];
  for (const e of kept) {
    const top = e.path.split("/")[0] ?? "";
    if (e.path.split("/").some((seg) => seg.startsWith("."))) findings.push({ file: e.path, rule: "not-portable", detail: "a hidden file (like .env) is never shared" });
    else if (!(PACKAGE_DIRS.includes(top) && e.path.includes("/")) && !PACKAGE_FILES.includes(e.path)) findings.push({ file: e.path, rule: "not-portable", detail: `outside a protocol 2 package (${[...PACKAGE_FILES, ...PACKAGE_DIRS.map((d) => `${d}/`)].join(", ")})` });
    else if (e.mode === "120000") findings.push({ file: e.path, rule: "symlink", detail: "a link: share the file itself" });
    else if (!PORTABLE.test(e.path)) findings.push({ file: NAMES, rule: "not-portable", detail: "a file name a share can't carry: letters, digits, . _ - and / only" });
    else if (e.size !== undefined && !e.bytes) findings.push({ file: "", rule: "too-big", detail: `the folder holds over ${READ_MAX} bytes: a shared module is at most ${SHARE_MAX.files} files and ${SHARE_MAX.total} characters` });
    else if (!e.bytes) findings.push({ file: e.path, rule: "not-portable", detail: "not a regular file (a submodule)" });
    else if (e.mode === "100755") findings.push({ file: e.path, rule: "not-portable", detail: "an executable file: a share carries no file modes" });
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
  if (files.length > SHARE_MAX.files || total > SHARE_MAX.total) {
    findings.push({ file: "", rule: "too-big", detail: `${files.length} files, ${total} characters: a shared module is at most ${SHARE_MAX.files} files and ${SHARE_MAX.total} characters` });
  }
  // What only this instance holds: a skill, a manager or a routine's agent from another of its local modules.
  if (manifest) {
    let raw: unknown;
    try {
      raw = Bun.YAML.parse(manifest.text);
    } catch {
      raw = undefined;
    }
    // Read as the loader reads a local module; the raw `version` and `core` are what the share itself carries.
    const parsed = parseManifest(withLegacyLocalHeader(raw), "local");
    const m = parsed.ok ? parsed.manifest : undefined;
    const header = isMap(raw) ? raw : {};
    const ownerOf = (agent: string) => s.others.find((o) => o.agents.includes(agent))?.name;
    // Fixed text: a manifest value may itself hold a secret, so none is repeated here.
    const local = (what: string, other: string | undefined) => {
      if (other) findings.push({ file: "manifest.yaml", rule: "local-reference", detail: `${what} from another of this instance's local modules: share it inside this module, or drop it` });
    };
    if (!m) findings.push({ file: "manifest.yaml", rule: "not-portable", detail: "its manifest does not load as a module: fix it before sharing" });
    else if (m.name !== module) findings.push({ file: "manifest.yaml", rule: "not-portable", detail: `its name is not ${module}` });
    // A share loads as third-party where it lands: what that tier refuses (owner identity, isolation) blocks it here, by key.
    const there = m ? parseManifest(withLegacyLocalHeader(raw), "third-party") : undefined;
    if (there && !there.ok) for (const e of there.errors) findings.push({ file: "manifest.yaml", rule: "not-portable", detail: `as a third-party module: ${e.slice(0, 300)}` });
    // A share is third-party on the install it reaches, where the local module API's version window does not apply.
    if (m && (header.version === undefined || header.core === undefined)) findings.push({ file: "manifest.yaml", rule: "not-portable", detail: "it names no version or core: add both before sharing, as a shared module loads as third-party, where they are required" });
    for (const a of Object.values(m?.agents ?? {})) {
      for (const skill of a.skills ?? []) local("an agent uses a skill", s.others.find((o) => skill.startsWith(`${o.name}.`))?.name);
      if (a.reports_to) local("an agent reports to an agent", ownerOf(a.reports_to));
    }
    for (const r of Object.values(m?.routines ?? {})) local("a routine runs as an agent", ownerOf(r.agent));
  }
  for (const f of files) findings.push(...scan(f.path, f.text));
  const unique = [...new Map(findings.map((f) => [`${f.file}|${f.rule}|${f.detail}`, f])).values()];
  if (unique.length) return { findings: unique };
  return { files: files.map((f) => ({ path: f.path, text: f.text })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), digest: `sha256:${treeDigest(files)}` };
}

const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const LocalSource = z.looseObject({ repo: z.string(), path: z.string(), sha: SHA, digest: z.string() });
const MarketSource = z.looseObject({ marketplace: z.string(), sha: SHA });
const refuse = (why: string): never => {
  throw new HostRefused(why);
};

type ShareDeps = { store: Store; ws: WorkspaceId; vault: Vault; repos?: RepoTrees; marketplaces?: MarketplaceHeads };

// What the scan compares, read now: every vault value, the values the owner set, live memory facts and the profile.
async function sensitive(d: ShareDeps, module: string, repo: string): Promise<Sensitive> {
  const secrets = d.vault.list().flatMap((name) => d.vault.get(name) ?? []);
  const q = (sql: string) => d.store.pool.query(sql, [d.ws]).then((r) => r.rows);
  // The marketplaces the owner saved count as setting values: a private one's address stays here.
  const settings = await q("select key, value from core.settings where workspace_id = $1 union all select 'saved marketplace', jsonb_build_array(url, sha) from core.marketplaces where workspace_id = $1");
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

/** The digest its pin recorded for a local module's folder (fetch.ts `fetchLocal`): the folder's every file under `module/`
 *  and each declared agent's `agents/<key>.md` rules under `rules/`; undefined when a file's bytes weren't read. */
async function pinDigest(repos: RepoTrees, repo: string, sha: string, entries: TreeEntry[]): Promise<string | undefined> {
  const files: { path: string; bytes: Buffer }[] = [];
  for (const e of entries) {
    if (!e.bytes) return undefined;
    files.push({ path: `module/${e.path}`, bytes: e.bytes });
  }
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(entries.find((e) => e.path === "manifest.yaml")?.bytes?.toString("utf8") ?? "");
  } catch {
    raw = undefined;
  }
  const keys = ruleKeys(raw);
  const rules = keys.length ? ((await repos.tree(repo, sha, "agents", READ_MAX)) ?? []) : [];
  for (const key of keys) {
    const rule = rules.find((e) => e.path === `${key}.md`);
    if (!rule) continue;
    if (!rule.bytes) return undefined;
    files.push({ path: `rules/${key}.md`, bytes: rule.bytes });
  }
  return `sha256:${treeDigest(files)}`;
}

/** The library's host functions, declared only by a module with `hub: true` (product-only). */
export function shareFns(d: ShareDeps): Map<string, HostFn> {
  const fns = new Map<string, HostFn>();
  const add = <S extends z.ZodType>(name: string, args: S, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>) =>
    fns.set(name, { args, declared: (m: LoadedModule) => m.manifest.powers?.includes("hub") === true, run: (call, a) => run(call, args.parse(a)) });

  // A local module's package at the commit the install pins (never a commit the worker names), or the scan's findings.
  add("share.export", HostFns["share.export"].args, async (_call, a) => {
    const { rows } = await d.store.pool.query("select tier, source from core.modules where workspace_id = $1 and name = $2", [d.ws, a.module]);
    if (rows[0]?.tier !== "local") refuse(`${a.module} is not a local module: only the instance's own modules are shared`);
    const pin = LocalSource.safeParse(rows[0]?.source);
    if (!pin.success) return refuse(`${a.module} runs from no pinned instance commit yet`);
    if (pin.data.path !== `modules/${a.module}`) refuse(`${a.module} is pinned at another module's folder`);
    if (a.sha !== undefined && a.sha !== pin.data.sha) refuse(`${a.module} is pinned at ${pin.data.sha.slice(0, 12)}, not ${a.sha.slice(0, 12)}: preview the pinned commit`);
    const repos = d.repos ?? refuse("the instance repository is not readable on this install");
    const entries = (await repos.tree(pin.data.repo, pin.data.sha, pin.data.path, READ_MAX)) ?? refuse(`${pin.data.path} is not in the instance repository at ${pin.data.sha.slice(0, 12)}`);
    const r = exportTree(a.module, entries, await sensitive(d, a.module, pin.data.repo));
    // The folder read is exactly the one the install runs: its digest is the pin's.
    if ("digest" in r && (await pinDigest(repos, pin.data.repo, pin.data.sha, entries)) !== pin.data.digest) refuse(`${a.module}'s files at ${pin.data.sha.slice(0, 12)} are not the ones its pin was reviewed with`);
    return { module: a.module, sha: pin.data.sha, ...r };
  });

  // Each marketplace the owner saved, with the modules installed from it at their pins and its head's advisories file:
  // `absent` when it has none, `unread` when the head can't be read, so a failed read never shows as clear.
  add("advisories.read", HostFns["advisories.read"].args, async () => {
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
        const file = await d.marketplaces.advisories(String(m.url));
        out.push({ marketplace: String(m.name), installed, file: file ?? null, ...(file === undefined ? { absent: true } : {}) });
      } catch (err) {
        out.push({ marketplace: String(m.name), installed, file: null, unread: errText(err).slice(0, 300) });
      }
    }
    return out;
  });

  add("marketplace.ancestor", HostFns["marketplace.ancestor"].args, async (_call, a) => {
    const { rows } = await d.store.pool.query("select url from core.marketplaces where workspace_id = $1 and name = $2", [d.ws, a.marketplace]);
    const url = rows[0]?.url ?? refuse(`no marketplace ${a.marketplace}`);
    const heads = d.marketplaces ?? refuse("marketplace heads are not readable on this install yet");
    return heads.isAncestor(String(url), a.commit, a.of);
  });
  return fns;
}
