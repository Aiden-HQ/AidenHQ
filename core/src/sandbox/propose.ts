import { createHash } from "node:crypto";
import { z } from "zod";
import { errText, isMap, literalCredential, refuse, REVIEW_PARTS_MAX, secretIn, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { parseManifest, withLegacyLocalHeader } from "@aidenhq/core-sdk";
import type { RowsQuery, Store } from "../store/index.ts";
import { reviewParts, type Executor, type ToolCall } from "../writes/index.ts";
import type { CodeHost } from "./codehost.ts";
import { AIDENHQ_COMMITTER, PREFLIGHT_MS, stagedRef, type GitCache } from "./git.ts";
import { AgentNewArgs, askOf, introduce, renderAgent, type NewAgents } from "./simple-agent.ts";
import { applyLibrary, filesOf, isText, LIBRARY, LibraryArgs, refused, routineModule } from "./library.ts";

// `code.propose_module`: the one write onto the instance repo outside apply. A bounded module proposal becomes one commit whose parent is the proposal's
// `base` and whose every path lies under `modules/<name>/`; it lands only while the instance's main is still at `base`.
// The commit is deterministic, so `prepare` binds its sha (`expected`) into the write before anything is sent, and
// `status` proves delivery by finding it in the instance's history.

const LIMITS = { files: 200, file: 400_000, total: 800_000, plan: 8_000, path: 300 };
// The local-module name the fetcher accepts (modhost/fetch.ts), within 41 characters.
const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const SHA = /^[0-9a-f]{40}$/;
// A module file `modules/<name>/<path>` an apply may land: plain segments, no hidden file (but a last `.dockerignore`), no
// `node_modules` or `dist`.
const MODULE_FILE = /^modules\/[a-z0-9][a-z0-9-]{0,62}\/(?:(?!(?:node_modules|dist)\/)[A-Za-z0-9_][A-Za-z0-9._@+-]*\/)*(?:(?!(?:node_modules|dist)$)[A-Za-z0-9_][A-Za-z0-9._@+-]*|\.dockerignore)$/;
// Text only: no NUL or other control characters but tab, newline and carriage return.
const TEXT = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;
const PLAN_FILE = "PLAN.md";
const MANIFEST = "manifest.yaml";

/** What a module proposal may hold, so a download that cannot go back is refused up front: files, a file's and all files' characters, and text only. */
export const MODULE_BOUNDS = { files: LIMITS.files, file: LIMITS.file, total: LIMITS.total, isText: (s: string) => TEXT.test(s) };
const ProposeArgs = z.object({ name: z.string(), base: z.string(), files: z.record(z.string(), z.string()), plan: z.string() }).strict();
// `from` and `change`: the pin change the write makes (`pinChange`), bound so the reviewer reads what will run, not only the
// write's own diff; `change_digest` matches `change` and lets the reviewer read a large change in bounded parts.
// A write stored by an older kernel has neither: optional so it still decodes (its `status` can prove a commit that landed, and
// `ready` skips the pin-moved check it has no measurement for), instead of leaving the write unknown across the upgrade.
// `asked`: the owner's message an `agent_new` was made from.
const ProposePrepared = z.object({ name: z.string(), base: z.string(), files: z.record(z.string(), z.string()), plan: z.string(), repo: z.string(), branch: z.string(), expected: z.string(), from: z.string().nullable().optional(), change: z.string().optional(), change_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(), deletions: z.array(z.string()).optional(), asked: z.string().optional() }).strict();
type ProposePrepared = z.infer<typeof ProposePrepared>;
/** A prepared write from apply's deletions-only form: no module, no files, at least one path to retire or remove. */
const deletionsOnly = (p: ProposePrepared): p is ProposePrepared & { deletions: string[] } => p.deletions !== undefined && p.deletions.length > 0 && p.name === "" && Object.keys(p.files).length === 0;

/** The keys of these rule paths (all validated as agent rules by the caller). */
const ruleKeys = (paths: string[]) => [...new Set(paths.flatMap((path) => { const key = AGENT_RULE.exec(path)?.[1]; return key ? [key] : []; }))];

/** The first of these keys that a claiming agent row holds in this workspace, or undefined when none is claimed. */
async function heldAgentKey(db: RowsQuery, ws: WorkspaceId, keys: string[]): Promise<string | undefined> {
  if (!keys.length) return undefined;
  // A row claims its key when it is enabled, owned by a module, or a team member; a plain disabled legacy row kept for
  // history does not keep its instance rule from being retired.
  const held = (await db.query("select key from core.agents where workspace_id = $1 and key = any($2::text[]) and (enabled is true or module is not null or template is not null)", [ws, keys])).rows;
  return held.length ? (isMap(held[0]) && typeof held[0].key === "string" ? held[0].key : keys[0]) : undefined;
}
// `head`: the commit the caller uploaded; a later upload of the branch in between refuses the call rather than apply that one.
const ApplyArgs = z.object({ repo: z.string().min(1).max(200), branch: z.string().min(1).max(200), head: z.string().regex(/^[0-9a-f]{40}$/) }).strict();
type ProposeDeps = { store: Store; git: GitCache; codeHost: CodeHost; instanceRepo(): string | undefined };
// The most a single reviewed change (a rule retirement) reads whole: what a reviewed push carries, within the reviewer's
// one-call budget.
const CHANGE_MAX = 150_000;
// The most serialized characters a pin's whole change may be when the reviewer reads it across bounded parts: a
// whole-module diff of the 800k-character module bound plus the rules it installs, beside the module's files in the write's
// arguments. Past it the module must shrink before it can be pinned.
const PIN_CHANGE_MAX = 2_000_000;
// The most bytes a module removal reads to check its files are text: a UTF-8 character takes at most three bytes per JS
// code unit, so a folder over this many bytes cannot fit PIN_CHANGE_MAX characters of review.
const REVIEW_BYTES_MAX = PIN_CHANGE_MAX * 3;
// An agent key as the loader takes one (modhost/fetch.ts AGENT_KEY).
const AGENT_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
// A top-level instance rule file an apply may retire.
const AGENT_RULE = /^agents\/([a-z0-9][a-z0-9-]{0,62})\.md$/;
// The commit a deletions-only apply makes.
const RETIRE_MESSAGE = "chore(agents): retire dead instance rules";
// A path under modules/; the first segment after it is the module's name.
const MODULE_PATH = /^modules\/([^/]+)\//;
// The most serialized characters a module removal's deletion manifest may be: it travels in the write's arguments and every
// review part, so it stays well inside one part.
const DELETIONS_MAX = 100_000;

// A path strictly inside a module's folder: plain segments, no backslash or control character.
const inModule = (path: string, name: string) => {
  const prefix = `modules/${name}/`;
  if (!path.startsWith(prefix) || path.includes("\\") || /[\x00-\x1f\x7f]/.test(path)) return false;
  return path.slice(prefix.length).split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
};
// A module removal's validated module name, when every deletion path lies plain inside one local module's folder; undefined
// when the paths are not all under modules/ (a rule retirement), and a refusal when they are an invalid module removal.
function parseModuleRemoval(deletions: string[]): { name: string } | Refusal | undefined {
  if (!deletions.length || !deletions.every((path) => path.startsWith("modules/"))) return undefined;
  const first = deletions[0] ?? "";
  const name = MODULE_PATH.exec(first)?.[1] ?? "";
  if (!NAME.test(name)) return refuse("bad_module", `a module removal deletes one local module's folder modules/<name>/: ${first.slice(0, 120)} names no module of a local module`);
  if (name === LIBRARY) return refuse("use_library_change", "the library module is changed with library_change, which checks whose skills and routines each entry is: apply is for local modules of your own");
  for (const path of deletions) {
    if (!inModule(path, name)) return refuse("one_module", `a module removal deletes one module's folder modules/${name}/ only: ${path.slice(0, 120)} is outside it`);
  }
  if (new Set(deletions).size !== deletions.length) return refuse("bad_args", "a module removal names a file twice: apply again");
  if (JSON.stringify(deletions).length > DELETIONS_MAX) return refuse("too_many_files", `a module removal deletes over ${DELETIONS_MAX} characters of file paths at a time: remove some files in one apply first`);
  return { name };
}

/** A refusal when a module removal would delete a module core still runs or does not hold as local; undefined when it may go. */
async function removalRefusal(db: RowsQuery, ws: WorkspaceId, name: string): Promise<Refusal | undefined> {
  const row = (await db.query("select enabled, tier from core.modules where workspace_id = $1 and name = $2", [ws, name])).rows[0];
  if (!isMap(row)) return undefined;
  if (row.tier !== "local") return refuse("not_local", `${name} is a ${typeof row.tier === "string" ? row.tier : "non-local"} module in this workspace: only a local module's folder is removed from the instance repository`);
  if (row.enabled === true) return refuse("module_enabled", `${name} is still enabled in this workspace: turn it off on the board's Add page, under Installed, then apply again`);
  return undefined;
}

/** A refusal when a module removal's whole change cannot fit the reviewer's bounded parts beside the repeated arguments. */
function reviewPartsRefusal(p: ProposePrepared, rendered?: unknown): Refusal | undefined {
  if (typeof p.change !== "string" || p.change.length === 0) return undefined;
  if (!reviewParts({ args: p, ...(rendered === undefined ? {} : { rendered }) })) {
    return refuse("too_large_to_review", `what this removal deletes is too large to review beside its ${p.deletions?.length ?? 0}-file manifest in ${REVIEW_PARTS_MAX} parts: remove fewer files or shrink the module in the instance repository first`);
  }
  return undefined;
}

/** The commit a local module runs from (its pinned source), or null when it never ran. */
export async function runningPin(store: Store, ws: WorkspaceId, name: string): Promise<string | null> {
  const row = (await store.pool.query("select source from core.modules where workspace_id = $1 and name = $2 and tier = 'local'", [ws, name])).rows[0];
  const source = isMap(row) && isMap(row.source) ? row.source : undefined;
  return typeof source?.sha === "string" && SHA.test(source.sha) ? source.sha : null;
}

// What a local pin installs at `sha` (modhost/fetch.ts fetchLocal) besides the module's folder: the instance rules
// (`agents/<key>.md`) of each agent its manifest declares, by key; and the secret names that manifest declares.
async function pinned(git: GitCache, repo: string, name: string, sha: string): Promise<{ rules: Map<string, string>; declared: Set<string> }> {
  const text = await git.blob(repo, sha, `modules/${name}/manifest.yaml`, 400_000).catch(() => "absent" as const);
  let raw: unknown;
  try {
    raw = text === "absent" ? undefined : Bun.YAML.parse(text.toString("utf8"));
  } catch {
    raw = undefined;
  }
  const agents = isMap(raw) ? raw.agents : undefined;
  const rules = new Map<string, string>();
  for (const key of isMap(agents) ? Object.keys(agents).filter((k) => AGENT_KEY.test(k)) : []) {
    const body = await git.blob(repo, sha, `agents/${key}.md`, 400_000);
    if (body !== "absent") rules.set(`agents/${key}.md`, body.toString("utf8"));
  }
  return { rules, declared: walkManifest(raw).declared };
}

// A rule file's change as the pin sees it, whole (rules are short): what ran, then what will run.
const linesOf = (t: string | undefined) => (t === undefined ? [] : t.replace(/\n$/, "").split("\n"));
const ruleDiff = (path: string, was: string | undefined, now: string | undefined) =>
  [`--- ${was === undefined ? "/dev/null" : `a/${path}`}`, `+++ ${now === undefined ? "/dev/null" : `b/${path}`}`, ...linesOf(was).map((l) => `-${l}`), ...linesOf(now).map((l) => `+${l}`), ""].join("\n");

/**
 * What pinning the local module `name` at `to` changes in what runs: everything its pin installs, from the running pin (null: it
 * never ran, so nothing) to `to`: its folder, and each instance rule it installs on either side, compared as installed. When
 * the running pin's commit is unavailable in the instance repository, the comparison is from the empty tree, with a note in
 * the change, while `from` keeps the real running pin for staleness checks. The one measure of a pin: every pinning write
 * binds it for the reviewer, and the drift check reads it against the instance's main. `rules`: the rules part alone; `cut`:
 * past `max` characters; `declared`: the secret names `to`'s manifest declares.
 */
export async function pinChange(d: { store: Store; git: GitCache }, { ws, repo, name, to, max = PIN_CHANGE_MAX }: { ws: WorkspaceId; repo: string; name: string; to: string; max?: number }): Promise<{ from: string | null; files: string[]; diff: string; rules: string; cut: boolean; declared: Set<string> }> {
  const from = await runningPin(d.store, ws, name);
  // A pin the cache lacks (main was rewritten since) is fetched by its sha.
  if (from && !(await d.git.has(repo, from))) await d.git.fetch(repo, from);
  // The running pin may still be gone from the instance repository (history rewritten or replaced): compare from the empty
  // tree so the review reads the whole module at `to` plus its rules, and keep `from` as the real pin for staleness checks.
  const baseline = from !== null && !(await d.git.has(repo, from)) ? null : from;
  const note = from !== null && baseline === null ? `The running-pin commit ${from} is unavailable in the instance repository; the change is reviewed from the empty tree.\n` : "";
  const now = await pinned(d.git, repo, name, to);
  const was = baseline ? (await pinned(d.git, repo, name, baseline)).rules : new Map<string, string>();
  const ruled = [...new Set([...was.keys(), ...now.rules.keys()])].sort().filter((p) => was.get(p) !== now.rules.get(p));
  const rules = ruled.map((p) => ruleDiff(p, was.get(p), now.rules.get(p))).join("");
  const folder = await d.git.publishes(repo, to, [baseline], Math.max(0, max - rules.length - note.length), [`modules/${name}`]);
  const diff = note + folder.diff + rules;
  return { from, files: [...folder.files, ...ruled], diff, rules, cut: folder.cut || rules.length > max || diff.length > max, declared: now.declared };
}
/** The digest a pinning write binds beside its change, so the reviewer reads a large change in bounded parts only for the
 * change its prepare measured. */
export function changeDigest(change: string): string {
  return createHash("sha256").update(change).digest("hex");
}
/** A pin change the review can't cover whole, or whose added lines hold what looks like a credential (a commit made straight
 * to main passed no proposal check), is refused, never reviewed in part or sent on. Removed lines already ran in the pinned module. */
export function changeRefusal(c: { cut: boolean; diff: string; declared: Set<string> }): Refusal | undefined {
  // Counted serialized, as the reviewer's payload parts are: escaping expands a diff and counts against its part budget.
  if (c.cut || JSON.stringify(c.diff).length > PIN_CHANGE_MAX) return refuse("too_large_to_review", `what this pin changes is over ${PIN_CHANGE_MAX} characters, more than its whole review covers in ${REVIEW_PARTS_MAX} parts: shrink the module in the instance repository first`);
  // `publishes` encodes a binary file as a base85 patch: the added-line scan below sees neither its bytes nor its content.
  if (/^GIT binary patch$/m.test(c.diff)) return refuse("binary_in_review", "what this pin changes holds a binary file, which the review can't read: a local module is text only, so keep the binary outside modules/<name>/ and agents/");
  const added = c.diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).join("\n");
  if (secretIn(added, { declared: c.declared })) return refuse("secret_in_change", "what this pin changes holds what looks like a credential: take it out of the instance repository with a reviewed change first. Keep secrets out of code: a module declares a secret by name and the owner sets its value on the board");
  return undefined;
}

// Module API 2's OAuth layout, under `auth.oauth`, which a module API 2 manifest keeps until module API 4.
const API2_OAUTH = "connections.*.transport.auth.oauth";
// The manifest fields that name a vault secret (in the SDK's grammar for one) or an OAuth endpoint, by path; `*` is any map
// key or list item.
const NAMES_AT = ["connections.*.transport.auth.secret", "connections.*.transport.auth.secret_map", "connections.*.transport.auth.path_token", "connections.*.transport.auth.client.id_secret", "connections.*.transport.auth.client.secret_secret", "sources.*.webhook.verify.secret", "setup_flows.*.steps.*.secret", "connections.*.sends.*.save.*", "connections.*.transport.auth.install.save.*", "contributes.*.*.secret_map", "pages.*.secret_maps.*.secret", `${API2_OAUTH}.client.id_secret`, `${API2_OAUTH}.client.secret_secret`, `${API2_OAUTH}.install.save.*`].map((p) => p.split("."));
const ENDPOINT_AT = ["connections.*.transport.auth.endpoints.token", `${API2_OAUTH}.endpoints.token`].map((p) => p.split("."));
const SECRET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const ENDPOINT = /^https:\/\/[^\s@?#]+$/;
const at = (path: string[], pattern: string[]) => path.length === pattern.length && pattern.every((seg, i) => seg === "*" || seg === path[i]);

// One walk of a parsed manifest, along every path (an alias can put one node in several places) within a node budget:
// the names its reference fields hold, each in its field's grammar, and its `secrets:` keys (`declared`); and whether a
// credential-named field elsewhere holds a literal (`literal`: a block scalar the text scan reads past).
function walkManifest(v: unknown, path: string[] = [], out = { declared: new Set<string>(), literal: false, left: 50_000 }): typeof out {
  if (!v || typeof v !== "object") return out;
  for (const [k, x] of Object.entries(v)) {
    if (--out.left < 0) return out;
    const here = [...path, Array.isArray(v) ? "*" : k];
    if (here.length === 2 && here[0] === "secrets") out.declared.add(k);
    if (typeof x === "string" || typeof x === "number") {
      const text = String(x);
      const named = NAMES_AT.some((p) => at(here, p)) ? SECRET_NAME.test(text) : ENDPOINT_AT.some((p) => at(here, p)) && ENDPOINT.test(text);
      if (named) out.declared.add(text);
      // One word, as an unquoted assignment's value is: prose under a credential name holds no credential.
      else if (!/\s/.test(text.trim()) && literalCredential(k, text.trim())) out.literal = true;
    } else walkManifest(x, here, out);
  }
  return out;
}

/** Checks on a module proposal, in its words; undefined when it may be filed. */
export function proposalRefusal(p: z.infer<typeof ProposeArgs>): Refusal | undefined {
  if (!NAME.test(p.name)) return refuse("bad_proposal", "name: a lowercase letter, then lowercase letters, digits and hyphens, at most 41 characters");
  if (!SHA.test(p.base)) return refuse("bad_proposal", "base: the 40-character commit build_guide named as the instance's main");
  if (!p.plan.trim() || p.plan.length > LIMITS.plan || !TEXT.test(p.plan)) return refuse("bad_proposal", `plan: one page of text, at most ${LIMITS.plan} characters`);
  if (secretIn(p.plan)) return refuse("bad_proposal", "plan: holds what looks like a credential: the plan is written into the module and shown on the card");
  const paths = Object.keys(p.files);
  if (!paths.length || paths.length > LIMITS.files) return refuse("bad_proposal", `files: one to ${LIMITS.files} files`);
  // Size first, so every scan runs on bounded text, and the names scanned before any refusal quotes one.
  if (paths.some((rel) => rel.length > LIMITS.path)) return refuse("bad_proposal", `files: a file name over ${LIMITS.path} characters`);
  if (secretIn(paths.join("\n"))) return refuse("bad_proposal", "files: a file name holds what looks like a credential");
  let total = 0;
  for (const rel of paths) {
    const text = p.files[rel] ?? "";
    if (rel.includes("\\") || rel.startsWith("/") || !MODULE_FILE.test(`modules/${p.name}/${rel}`)) return refuse("bad_proposal", `${rel}: not a file of a module (a relative path of plain names; no hidden file, node_modules or dist)`);
    if (!TEXT.test(text)) return refuse("bad_proposal", `${rel}: text only (a binary file can't be proposed)`);
    if (text.length > LIMITS.file) return refuse("bad_proposal", `${rel}: over ${LIMITS.file} characters`);
    total += text.length;
  }
  if (total > LIMITS.total) return refuse("bad_proposal", `files: ${total} characters in all, over ${LIMITS.total}`);
  if (PLAN_FILE in p.files) return refuse("bad_proposal", `${PLAN_FILE}: the plan is written there; send it as plan`);
  const yaml = p.files[MANIFEST];
  if (typeof yaml !== "string") return refuse("bad_proposal", "files: a module has a manifest.yaml");
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(yaml);
  } catch (e) {
    // Its message can quote the manifest.
    return refuse("bad_proposal", secretIn(yaml) ? "manifest.yaml: not YAML" : `manifest.yaml: not YAML (${errText(e).slice(0, 200)})`);
  }
  const { declared, literal, left } = walkManifest(raw);
  if (left < 0) return refuse("bad_proposal", "manifest.yaml: too many nodes (aliases included)");
  if (literal) return refuse("bad_proposal", "manifest.yaml: holds what looks like a credential. Keep secrets out of code: the module declares a secret by name and the owner sets its value on the board");
  for (const rel of paths) if (secretIn(p.files[rel] ?? "", rel === MANIFEST ? { declared } : {})) return refuse("bad_proposal", `${rel}: holds what looks like a credential. Keep secrets out of code: the module declares a secret by name and the owner sets its value on the board`);
  // A module the core loads: its protocol 2 manifest, named as its folder.
  const m = parseManifest(withLegacyLocalHeader(raw), "local");
  if (!m.ok) return refuse("bad_proposal", `manifest.yaml: ${m.errors.join("; ").slice(0, 500)}`);
  if (m.manifest.name !== p.name) return refuse("bad_proposal", `manifest.yaml names ${m.manifest.name}, not ${p.name}`);
  return undefined;
}

export function proposeModule(d: ProposeDeps) {
  const dir = (name: string) => `modules/${name}`;

  // The commit the proposal makes, built in the cache and checked: parent `base`, every changed path under the module.
  // Refused while the instance's main is not at `base`. `reviewed`: the write pins under the AI reviewer (apply, library_change),
  // so it binds the pin change for it; an unreviewed proposal (propose_module) binds only the running pin.
  async function build(ws: WorkspaceId, p: { name: string; base: string; files: Record<string, string>; plan: string }, reviewed: boolean): Promise<Omit<ProposePrepared, "name" | "base" | "files" | "plan"> | Refusal> {
    const taken = await d.store.pool.query("select tier from core.modules where workspace_id = $1 and name = $2 and tier <> 'local'", [ws, p.name]);
    const tier = taken.rows[0]?.tier;
    if (tier === "official") return refuse("official_module", `${p.name} is an official module: a change to it is a pull request on the product repo`);
    if (tier) return refuse("name_taken", `${p.name} is a ${String(tier)} module here: name the proposal something else`);
    const repo = d.instanceRepo();
    if (!repo || !(await d.codeHost.reachable(repo, { write: true }))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
    const { defaultBranch: branch } = await d.git.fetch(repo, p.base);
    if (!(await d.git.has(repo, p.base))) return refuse("base_moved", `${p.base.slice(0, 12)} is not a commit of the instance repository: download the kit again`);
    const expected = await d.git.commitFolder(repo, p.base, dir(p.name), { ...p.files, [PLAN_FILE]: p.plan }, `feat(modules): ${p.name}\n\nProposed module ${p.name}.\n`, AIDENHQ_COMMITTER);
    const tip = await d.git.resolve(repo, `refs/heads/${branch}`);
    // This very proposal already on main (a retry after a lost answer) is still this write; any other proposal needs
    // main at its base.
    const landed = tip !== undefined && (tip === expected || (await d.git.descends(repo, expected, tip)));
    if (tip !== p.base && !landed) return refuse("base_moved", `the instance's ${branch} is at ${(tip ?? "nothing").slice(0, 12)}, not ${p.base.slice(0, 12)}: download the kit again and propose on the new base`);
    const { files } = await d.git.publishes(repo, expected, [p.base], 0);
    const stray = files.find((f) => !f.startsWith(`${dir(p.name)}/`));
    if (stray) return refuse("outside_module", `${stray.slice(0, 120)} is outside ${dir(p.name)}/`);
    // The module runs what it ran before plus everything main holds for it beyond that: the change is measured from the running
    // pin. A module that never ran shows its folder as the files; what else it installs (its agents' instance rules) is the change.
    if (!reviewed) return { repo, branch, expected, from: await runningPin(d.store, ws, p.name), change: "" };
    const change = await pinChange(d, { ws, repo, name: p.name, to: expected });
    // A module that never ran has no earlier folder to compare: its files are the proposal itself (already reviewed as `files`),
    // so only the rules it installs are the change, and the discarded folder diff must not count against its size.
    const shown = change.from === null ? { ...change, diff: change.rules, cut: change.rules.length > PIN_CHANGE_MAX } : change;
    const bad = changeRefusal(shown);
    if (bad) return bad;
    return { repo, branch, expected, from: change.from, change: shown.diff, ...(shown.diff ? { change_digest: changeDigest(shown.diff) } : {}) };
  }

  // What a deletions-only apply retires: top-level agents/<key>.md files main holds and the branch head has removed, for keys
  // no claiming agent row and no local module manifest claims. The commit is one deterministic removal on `base`; its diff is the review.
  async function retireRulesChange(ws: WorkspaceId, p: { repo: string; base: string; head?: string; deletions: string[] }): Promise<{ expected: string; change: string } | Refusal> {
    const { repo, base, head, deletions } = p;
    if (!deletions.length) return refuse("nothing_to_apply", "the branch retires no instance rules");
    if (deletions.length > LIMITS.files) return refuse("too_many_files", `a deletions-only apply retires at most ${LIMITS.files} rule files at a time`);
    for (const path of deletions) {
      if (!AGENT_RULE.test(path) || path.includes("\n") || path.includes("\r")) return refuse("agent_rule_only", `a deletions-only apply retires top-level agents/<key>.md rule files only: ${path.slice(0, 120)} is not one`);
      // ignore: an absent entry or a non-regular path is refused on the next line, not a failed read
      const atMain = await d.git.blob(repo, base, path, LIMITS.file).catch(() => undefined);
      if (atMain === undefined || atMain === "absent") return refuse("not_on_main", `${path.slice(0, 120)} is not a regular file in the instance's main: only a rule the main holds is retired`);
      if (head !== undefined) {
        // ignore: a path still at the head is refused below, whatever the entry is
        const atHead = await d.git.blob(repo, head, path, 1).catch(() => null);
        if (atHead !== "absent") return refuse("not_a_deletion", `${path.slice(0, 120)} is still at the branch's head: a retired rule is deleted, not edited or added`);
      }
    }
    const keys = ruleKeys(deletions);
    const held = await heldAgentKey(d.store.pool, ws, keys);
    if (held) return refuse("agent_in_use", `${held} still has an agent row in this workspace: an agent's instance rule is retired only after its agent is gone`);
    const modules = await d.git.tree(repo, base, "modules", 0);
    for (const entry of modules ?? []) {
      const m = /^([^/]+)\/manifest\.yaml$/.exec(entry.path);
      if (!m) continue;
      // ignore: an unreadable manifest is refused below, never assumed empty
      const text = await d.git.blob(repo, base, `modules/${entry.path}`, LIMITS.file).catch(() => undefined);
      if (text === undefined) return refuse("manifest_unreadable", `modules/${entry.path} could not be read as a regular file, so whether it declares ${keys.join(", ")} is unknown`);
      if (text === "absent") continue;
      let raw: unknown;
      try {
        raw = Bun.YAML.parse(text.toString("utf8"));
      } catch {
        return refuse("manifest_unreadable", `modules/${entry.path} is not YAML, so whether it declares ${keys.join(", ")} is unknown`);
      }
      const agents = isMap(raw) ? raw.agents : undefined;
      if (!isMap(agents)) continue;
      const declared = keys.find((key) => Object.hasOwn(agents, key));
      if (declared) return refuse("agent_declared", `${declared} is declared by modules/${m[1]}/manifest.yaml: a local module's agent rules are retired with the module`);
    }
    const edits = Object.fromEntries(deletions.map((path): [string, null] => [path, null]));
    const expected = await d.git.commitEdits(repo, base, edits, RETIRE_MESSAGE, AIDENHQ_COMMITTER);
    const { diff, cut } = await d.git.diffOf(repo, expected, base, deletions, CHANGE_MAX);
    if (cut) return refuse("too_large_to_review", `the retired rules are over ${CHANGE_MAX} characters, more than the review reads whole: retire them in smaller changes`);
    return { expected, change: diff };
  }

  // What a deletions-only apply removes: every regular file of one local module's folder main holds, none left at the
  // branch head, while the module is off in core (or never pinned). The commit is one deterministic removal on `base`; its
  // diff is the review, bound to the module parts the reviewer reads in bounded pieces.
  async function removeModuleChange(ws: WorkspaceId, p: { repo: string; base: string; head?: string; deletions: string[]; name: string }): Promise<{ name: string; expected: string; change: string; change_digest: string } | Refusal> {
    const { repo, base, head, deletions, name } = p;
    const entries = await d.git.tree(repo, base, `modules/${name}`, REVIEW_BYTES_MAX);
    if (!entries?.length) return refuse("module_removed", `the instance's main has no modules/${name}/ to remove`);
    const onMain = new Set<string>();
    for (const e of entries) {
      const path = `modules/${name}/${e.path}`;
      if (e.mode !== "100644" && e.mode !== "100755") return refuse("not_a_deletion", `${path.slice(0, 120)} is not a regular file in the instance's main: a module is removed only by deleting its regular files`);
      if (!e.bytes) return refuse("too_large_to_review", `modules/${name}/ is over ${REVIEW_BYTES_MAX} bytes to read whole for review: shrink the module in the instance repository first`);
      if (!isText(e.bytes) || !TEXT.test(e.bytes.toString("utf8"))) return refuse("binary_in_review", `${path.slice(0, 120)} is not text in the instance's main: a local module is text only, so the review can't read what removing it would delete`);
      onMain.add(path);
    }
    const deleting = new Set(deletions);
    if (onMain.size !== deleting.size || [...onMain].some((path) => !deleting.has(path))) {
      const left = [...onMain].filter((path) => !deleting.has(path));
      const missing = deletions.filter((path) => !onMain.has(path));
      return refuse("not_a_deletion", left.length
        ? `a module is removed only by deleting its whole folder modules/${name}/, PLAN.md included: this branch leaves ${left.slice(0, 5).join(", ").slice(0, 240)}`
        : `this branch deletes ${missing.slice(0, 5).join(", ").slice(0, 240)}, which the instance's main does not hold`);
    }
    if (head !== undefined && (await d.git.tree(repo, head, `modules/${name}`, 0))) return refuse("not_a_deletion", `modules/${name}/ is still at the branch's head: a module is removed only by deleting its whole folder, PLAN.md included`);
    const off = await removalRefusal(d.store.pool, ws, name);
    if (off) return off;
    const edits = Object.fromEntries(deletions.map((path): [string, null] => [path, null]));
    const expected = await d.git.commitEdits(repo, base, edits, `chore(modules): remove ${name}`, AIDENHQ_COMMITTER);
    const { diff, cut } = await d.git.diffOf(repo, expected, base, deletions.map((path) => `:(literal)${path}`), PIN_CHANGE_MAX);
    const bad = changeRefusal({ cut, diff, declared: new Set() });
    if (bad) return bad;
    return { name, expected, change: diff, change_digest: changeDigest(diff) };
  }

  // A deletions-only apply either removes one complete local module folder or retires dead instance rules.
  async function retireChange(ws: WorkspaceId, p: { repo: string; base: string; head?: string; deletions: string[] }): Promise<{ expected: string; change: string; name?: string; change_digest?: string } | Refusal> {
    const module = parseModuleRemoval(p.deletions);
    if (module === undefined) return await retireRulesChange(ws, p);
    if ("kind" in module) return module;
    return await removeModuleChange(ws, { ...p, name: module.name });
  }

  // A deletions-only apply's prepared write: no module, so it says so, and its commit is the whole review.
  async function retire(ws: WorkspaceId, p: { repo: string; branch: string; uploaded: string; base: string; head: string; deletions: string[]; task: string }): Promise<{ args: ProposePrepared } | Refusal> {
    const deletions = [...p.deletions].sort();
    try {
      const built = await retireChange(ws, { repo: p.repo, base: p.base, head: p.head, deletions });
      if ("kind" in built) return built;
      const plan = built.name !== undefined
        ? `Deletions-only apply (no module): remove modules/${built.name}/ (${deletions.length} files) from \`${p.uploaded}\` at ${p.head} of ${p.repo}, task ${p.task}.`
        : `Deletions-only apply (no module): retire ${deletions.join(", ")} from \`${p.uploaded}\` at ${p.head} of ${p.repo}, task ${p.task}.`;
      const args: ProposePrepared = {
        name: "",
        base: p.base,
        files: {},
        plan,
        repo: p.repo,
        branch: p.branch,
        expected: built.expected,
        deletions,
        change: built.change,
        ...(built.change_digest !== undefined ? { change_digest: built.change_digest } : {}),
      };
      if (built.name !== undefined) {
        const bad = reviewPartsRefusal(args);
        if (bad) return bad;
      }
      return { args };
    } catch (e) {
      return refuse("proposal_unavailable", `the change could not be checked, so nothing was written: ${errText(e).slice(0, 300)}`);
    }
  }

  // Rebuilt and rechecked right before sending a deletions-only apply: the same removal, and what it depends on still holds.
  async function retired(ws: WorkspaceId, p: ProposePrepared, rendered?: unknown): Promise<{ already: boolean } | Refusal> {
    if (!deletionsOnly(p)) return refuse("bad_args", "a deletions-only apply has no module, no files and at least one path to retire or remove");
    if (p.repo !== d.instanceRepo()) return refuse("no_instance_repo", "the instance repository changed since the change");
    const { defaultBranch } = await d.git.fetch(p.repo);
    if (defaultBranch !== p.branch) return refuse("base_moved", "the instance's default branch changed since the change");
    if (await landedAt(p)) return { already: true };
    const tip = await d.git.resolve(p.repo, `refs/heads/${p.branch}`);
    if (tip !== p.base) return refuse("base_moved", `the instance's ${p.branch} is at ${(tip ?? "nothing").slice(0, 12)}, not ${p.base.slice(0, 12)}: merge the main in and apply again`);
    const built = await retireChange(ws, { repo: p.repo, base: p.base, deletions: p.deletions ?? [] });
    if ("kind" in built) return built;
    if (built.expected !== p.expected) return refuse("changed", "the deletions no longer build the commit they were filed with");
    if (p.change !== undefined && built.change !== p.change) return refuse("pin_moved", built.name !== undefined ? "the module removal changed since this change was read: make the change again" : "the retired rules changed since this change was read: make the change again");
    if (built.name !== undefined) {
      if (built.change_digest === undefined || p.change_digest !== built.change_digest) return refuse("pin_moved", "the module removal changed since this change was read: make the change again");
      const bad = reviewPartsRefusal({ ...p, change: built.change, change_digest: built.change_digest }, rendered);
      if (bad) return bad;
    } else if (p.change_digest !== undefined) {
      // The diff is already bound above; rule retirements carry a digest only when one was stored, so check it then.
      const digest = built.change_digest ?? (typeof built.change === "string" ? changeDigest(built.change) : undefined);
      if (p.change_digest !== digest) return refuse("pin_moved", "the retired rules changed since this change was read: make the change again");
    }
    return { already: false };
  }

  async function landedAt(p: ProposePrepared): Promise<boolean> {
    await d.git.fetch(p.repo);
    const tip = await d.git.resolve(p.repo, `refs/heads/${p.branch}`);
    return tip !== undefined && (tip === p.expected || (await d.git.descends(p.repo, p.expected, tip)));
  }

  return {
    retire,
    async prepare(ws: WorkspaceId, raw: unknown, reviewed = false): Promise<{ args: ProposePrepared } | Refusal> {
      const args = ProposeArgs.safeParse(raw);
      if (!args.success) return refuse("bad_args", "pass { name, base, files, plan }");
      const bad = proposalRefusal(args.data);
      if (bad) return bad;
      try {
        const b = await build(ws, args.data, reviewed);
        return "kind" in b ? b : { args: { ...args.data, ...b } };
      } catch (e) {
        return refuse("proposal_unavailable", `the proposal could not be checked, so nothing was written: ${errText(e).slice(0, 300)}`);
      }
    },
    // Rebuilt and rechecked right before sending: the same commit, the main still at `base`, nothing outside the module.
    async ready(ws: WorkspaceId, p: ProposePrepared, reviewed: boolean, rendered?: unknown): Promise<{ already: boolean } | Refusal> {
      if (p.deletions !== undefined) return retired(ws, p, rendered);
      const bad = proposalRefusal(p);
      if (bad) return bad;
      if (p.repo !== d.instanceRepo()) return refuse("no_instance_repo", "the instance repository changed since the proposal");
      const { defaultBranch } = await d.git.fetch(p.repo, p.base);
      if (defaultBranch !== p.branch) return refuse("base_moved", "the instance's default branch changed since the proposal");
      // The commit already in the main's history (a retry after a lost answer): delivered, nothing sent again.
      if (await landedAt(p)) return { already: true };
      const b = await build(ws, p, reviewed);
      if ("kind" in b) return b;
      if (b.repo !== p.repo || b.branch !== p.branch || b.expected !== p.expected) return refuse("changed", "the proposal no longer builds the commit it was filed with, on the branch it was filed for");
      // A write stored before `from`/`change` were bound has no measured pin change to compare: its commit is what reconciles it.
      if (p.change !== undefined && (b.from !== p.from || b.change !== p.change)) return refuse("pin_moved", `${p.name} was pinned again since this change was read, so what it reviewed is not what would run: make the change again`);
      return { already: false };
    },
    // Delivered when the instance's main holds the expected commit, at its tip or anywhere in its history.
    landed: landedAt,
  };
}

type ProposalKit = ProposeDeps & {
  // Pins a landed module at its commit while it still runs `from` (pin.ts `pinAt`); absent when the install pins no local modules.
  pinAt?: (ws: WorkspaceId, p: { name: string; sha: string; from: string | null }) => Promise<string | undefined>;
  // An agent's proposal follows its task's rules: a trusted task, and the security rule on the instance repo.
  proposalRefusal(ws: WorkspaceId, task: string): Promise<Refusal | undefined>;
  newAgents?: NewAgents;
};
type Prepare = (ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }) => Promise<{ args: unknown } | Refusal>;

/** The proposal family's handlers: a module proposal, a library change and an apply, each one commit on the instance's main. */
export function proposalHandlers(k: ProposalKit) {
  const { store, git } = k;
  const propose = proposeModule(k);

  // A proposal's one commit, sent only while the instance's main is at its base, never past the preflight window.
  async function send(w: Parameters<Executor["execute"]>[0], p: ProposePrepared, task: string | null, pin: boolean): ReturnType<Executor["execute"]> {
    const notAfter = Date.now() + PREFLIGHT_MS;
    let token: string;
    try {
      const bad = task ? await k.proposalRefusal(w.ws, task) : undefined;
      if (bad) return { outcome: "failed", error: bad.why };
      const r = await propose.ready(w.ws, p, pin, w.rendered);
      if ("kind" in r) return { outcome: "failed", error: r.why };
      // Landed by an earlier try whose answer was lost: only the pin is left to do.
      if (r.already) return { outcome: "delivered", result: await landed(w.ws, p, pin) };
      ({ token } = await k.codeHost.as(p.repo, "write"));
    } catch (e) {
      return { outcome: "failed", error: `nothing was written: ${errText(e).slice(0, 300)}` };
    }
    const deleting = deletionsOnly(p) ? p.deletions : undefined;
    const module = deleting !== undefined ? parseModuleRemoval(deleting) : undefined;
    const gate = async () => {
      const stop = task ? (await k.proposalRefusal(w.ws, task))?.why : undefined;
      if (stop) return stop;
      // An agent row or a module switch can change while this write waits: check again at the push boundary.
      if (deleting === undefined) return undefined;
      if (module !== undefined) {
        if ("kind" in module) return module.why;
        return (await removalRefusal(store.pool, w.ws, module.name))?.why;
      }
      const held = await heldAgentKey(store.pool, w.ws, ruleKeys(deleting));
      return held ? `agent_in_use: ${held} is now an agent in this workspace, so its instance rule is not retired: apply again` : undefined;
    };
    // A rule retirement blocks core.agents writes and a module removal blocks core.modules writes, not the workspace-wide
    // declarations lock settings saves and module publishes take for every declaration: only an agent row can claim a
    // retired rule and only a core.modules row can switch a removed module back on, so unrelated saves run while the push is
    // out and one that would change either waits for it. Held across the final check and the push.
    const out = deleting === undefined
      ? await git.push(p.repo, p.expected, p.branch, token, p.base, notAfter, gate)
      : module !== undefined
        ? await store.tx(async (tx) => {
            await tx.query("lock table core.modules in share mode");
            const stop = "kind" in module ? module.why : (await removalRefusal(tx, w.ws, module.name))?.why;
            return stop ? { refused: stop } : await git.push(p.repo, p.expected, p.branch, token, p.base, notAfter, gate);
          })
        : await store.tx(async (tx) => {
            await tx.query("lock table core.agents in share mode");
            const held = await heldAgentKey(tx, w.ws, ruleKeys(deleting));
            return held ? { refused: `agent_in_use: ${held} is now an agent in this workspace, so its instance rule is not retired: apply again` } : await git.push(p.repo, p.expected, p.branch, token, p.base, notAfter, gate);
          });
    if (out !== "pushed") {
      if ("refused" in out) return { outcome: "failed", error: out.refused };
      if ("rejected" in out) return { outcome: "failed", error: `the instance repository refused the commit, so nothing landed (${out.rejected.slice(0, 200)}): if its main moved, propose again on the new base` };
      if (!(await propose.landed(p).catch(() => false))) return { outcome: "unknown", why: "the commit's answer was lost" };
    }
    return { outcome: "delivered", result: await landed(w.ws, p, pin) };
  }

  // A proposal's landed commit as its result. Its module takes effect once pinned at that commit, the one whose pin change
  // was reviewed (the pin is idempotent, so a try that finds the commit already landed pins too), and only while the module
  // still runs what the review measured from: a pin moved meanwhile is never rolled back. A pin that fails is said, not hidden;
  // whatever main holds beyond the commit is the drift check's (lifecycle/module-compat.ts), never carried in unreviewed.
  async function landed(ws: WorkspaceId, p: ProposePrepared, pin: boolean): Promise<Record<string, string>> {
    // A deletions-only apply has no module to pin: its landed commit is the whole result.
    if (deletionsOnly(p)) return { repo: p.repo, branch: p.branch, commit: p.expected };
    // A write stored before its pin change was bound has no measurement to pin by: its commit still lands, and the reviewed
    // `code.pin_module` (or the drift check's task) applies it, so nothing unreviewed runs.
    const unpinned = pin && k.pinAt
      ? p.from === undefined
        ? "the write was prepared before its pin change was bound: pin it with `code.pin_module` once its commit has landed"
        : await k.pinAt(ws, { name: p.name, sha: p.expected, from: p.from })
      : undefined;
    if (p.asked !== undefined && k.newAgents) return introduce(store.pool, ws, p, k.newAgents, unpinned);
    return { repo: p.repo, branch: p.branch, commit: p.expected, ...(unpinned ? { not_applied: `landed in the instance repository, but the module could not be pinned yet: ${unpinned}` } : {}) };
  }

  /** The module a routine_def change belongs to: an existing library key or the caller's own manifest at the instance's head
   * decides, and nothing else of those folders is read (a large or non-text file elsewhere in it is no reason to refuse a
   * library change). A manifest that is not YAML is refused rather than sent to the wrong module, where a routine would be
   * duplicated. */
  async function routineDefModule(caller: { key: string; module: string | null }, ch: { kind: "routine_def"; key: string }, repo: string, head: string, libraryFile: { path: string; text: string } | undefined): Promise<string | Refusal> {
    if (!caller.module || caller.module === LIBRARY) return LIBRARY;
    let callerManifest: string | undefined;
    try {
      const text = await git.blob(repo, head, `modules/${caller.module}/manifest.yaml`, 400_000);
      callerManifest = text === "absent" ? undefined : text.toString("utf8");
    } catch (e) {
      return refuse("bad_module", `modules/${caller.module}/manifest.yaml could not be read, so which module declares the routine is unknown: ${errText(e).slice(0, 300)}`);
    }
    return routineModule(caller, ch.key, callerManifest, libraryFile);
  }

  // An agent's skill, skill list or routine change: the `library` module at the instance's main with the change applied, as a proposal.
  const libraryChange: Prepare = async (ref, c) => {
    if (!ref) return refuse("not_allowed", "a library change is an agent's, from its own task");
    const bad = await k.proposalRefusal(c.ws, ref.task);
    if (bad) return bad;
    const args = LibraryArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", "pass { changes: [{ kind: skill | skills | routine_def, … }], why }");
    const who = (await store.pool.query("select key, module from core.agents where workspace_id = $1 and id = $2", [c.ws, ref.agent])).rows[0];
    if (!who) return refuse("unknown_agent", "no such agent");
    try {
      const repo = k.instanceRepo();
      if (!repo || !(await k.codeHost.reachable(repo, { write: true }))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
      const { head } = await git.fetch(repo);
      const caller = { key: String(who.key), module: typeof who.module === "string" ? who.module : null };
      const needsLibrary = caller.module && caller.module !== LIBRARY && args.data.changes.some((ch) => ch.kind === "routine_def");
      const readLibrary = async (file: "manifest.yaml" | "module.yaml"): Promise<{ path: string; text: string } | undefined | Refusal> => {
        if (!needsLibrary) return undefined;
        const path = `modules/${LIBRARY}/${file}`;
        try {
          const text = await git.blob(repo, head, path, 2_000_000);
          return text === "absent" ? undefined : { path, text: text.toString("utf8") };
        } catch (e) {
          return refuse("bad_library", `${path} could not be read, so which module declares the routine is unknown: ${errText(e).slice(0, 300)}`);
        }
      };
      const manifest = await readLibrary("manifest.yaml");
      if (refused(manifest)) return manifest;
      const moduleYaml = manifest === undefined ? await readLibrary("module.yaml") : undefined;
      if (refused(moduleYaml)) return moduleYaml;
      const libraryFile = manifest ?? moduleYaml;
      // An existing library key wins; otherwise a routine the caller's own module declares (`<agent>-<key>`, or the full key) is edited there.
      // One module per call: a batch that mixes routine modules, or a routine with a skill, is refused rather than split.
      const targets = new Set<string>();
      for (const ch of args.data.changes) {
        if (ch.kind !== "routine_def") { targets.add(LIBRARY); continue; }
        const target = await routineDefModule(caller, ch, repo, head, libraryFile);
        if (typeof target !== "string") return target;
        targets.add(target);
      }
      const [module = LIBRARY] = targets;
      if (targets.size !== 1) return refuse("one_module", "a library_change writes one module: send the routine change and the skill change as separate calls");
      const had = filesOf(await git.tree(repo, head, `modules/${module}`, 2_000_000), `modules/${module}`);
      if (refused(had)) return had;
      const built = applyLibrary(had, caller, args.data, module);
      if ("kind" in built) return built;
      return await propose.prepare(c.ws, { name: module, base: head, files: built.files, plan: built.plan }, true);
    } catch (e) {
      return refuse("proposal_unavailable", `the change could not be checked, so nothing was written: ${errText(e).slice(0, 300)}`);
    }
  };

  // A new agent that reads and reports, from the owner's one sentence: its module rendered in code (simple-agent.ts), as a proposal.
  const agentNew: Prepare = async (ref, c) => {
    const d = k.newAgents;
    if (!ref || !d) return refuse("not_allowed", "a new agent is made by an agent, from the owner's message in its own task");
    const bad = await k.proposalRefusal(c.ws, ref.task);
    if (bad) return bad;
    const args = AgentNewArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", `pass { job, instruction, reads, schedule?, timezone?, name? }: ${z.prettifyError(args.error).slice(0, 300)}. An agent that changes something, or needs code, an app or a page of its own, is designed with the owner first`);
    try {
      const ask = await store.tx((tx) => askOf(tx, ref, c.effect, d));
      if (!("asked" in ask)) return ask;
      const repo = k.instanceRepo();
      if (!repo || !(await k.codeHost.reachable(repo, { write: true }))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
      const { head } = await git.fetch(repo);
      const landed = new Set(((await git.tree(repo, head, "modules", 0)) ?? []).map((e) => e.path.split("/")[0] ?? ""));
      const made = await store.tx((tx) => renderAgent(tx, c.ws, args.data, d, landed));
      if ("kind" in made) return made;
      const filed = await propose.prepare(c.ws, { ...made, base: head }, true);
      return "kind" in filed ? filed : { args: { ...filed.args, asked: ask.asked } };
    } catch (e) {
      return refuse("proposal_unavailable", `the agent could not be made, so nothing was written: ${errText(e).slice(0, 300)}`);
    }
  };

  // `aidenhq apply` of an instance-repository branch, for what core keeps there: one local module's folder, or the
  // deletions-only removal of one complete local module folder or the retirement of dead top-level agents/<key>.md rule
  // files. The branch the run's computer uploaded, on the instance's current main; a module proposal is that folder at the
  // branch's head, a deletion its validated whole-folder paths.
  const applyBranch: Prepare = async (ref, c) => {
    if (!ref?.box) return refuse("not_in_computer", "code.apply applies a branch from an agent's own run in its computer: run `aidenhq apply <org/repo> <branch>`");
    const args = ApplyArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", "pass { repo, branch, head }");
    const bad = await k.proposalRefusal(c.ws, ref.task);
    if (bad) return bad;
    const { repo, branch, head } = args.data;
    const instance = k.instanceRepo();
    if (!instance || repo.toLowerCase() !== instance.toLowerCase()) return refuse("not_instance_repo", `apply lands only on the instance repository${instance ? ` (${instance})` : ""}, not ${repo.slice(0, 200)}: other repositories are published`);
    try {
      if (!(await k.codeHost.reachable(instance, { write: true }))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
      const staged = await git.resolve(instance, stagedRef(ref.box.sandbox, branch));
      if (!staged) return refuse("nothing_uploaded", `nothing of ${instance} \`${branch.slice(0, 200)}\` was uploaded from this run: run \`aidenhq apply ${instance} <branch>\` in your computer`);
      if (staged !== head) return refuse("state_mismatch", "the branch was uploaded again since: apply again");
      const { head: tip, defaultBranch } = await git.fetch(instance);
      if (!(await git.descends(instance, tip, head))) return refuse("base_moved", `${branch.slice(0, 200)} is not on the instance's main (${tip.slice(0, 12)}): \`aidenhq clone ${instance}\`, merge origin/main in, apply again`);
      // The paths only: an apply carries the module's files, not a patch.
      const { files: changed } = await git.publishes(instance, head, [tip], 0);
      if (!changed.length) return refuse("nothing_to_apply", `${branch.slice(0, 200)} changes nothing the instance's main lacks`);
      // A branch that touches agents/ is the deletions-only form, never a module: every path must be a dead rule file.
      if (changed.some((f) => f === "agents" || f.startsWith("agents/"))) return await propose.retire(c.ws, { repo: instance, branch: defaultBranch, uploaded: branch, base: tip, head, deletions: changed, task: ref.task });
      const names = new Set(changed.map((f) => /^modules\/([^/]+)\//.exec(f)?.[1] ?? ""));
      const [name = ""] = names;
      if (names.size !== 1 || !name) return refuse("one_module", `apply lands the files of one local module (modules/<name>/…) at a time: this branch changes ${changed.slice(0, 5).join(", ").slice(0, 300)}${changed.length > 5 ? ", …" : ""}. Settings, agents, grants, routines and module switches are change_settings and change_authority`);
      if (name === LIBRARY) return refuse("use_library_change", "the library module is changed with library_change, which checks whose skills and routines each entry is: apply is for local modules of your own");
      // A branch that deletes every file of one local module's folder removes it: one reviewed commit, no pin.
      if (!(await git.tree(instance, head, `modules/${name}`, 0))) return await propose.retire(c.ws, { repo: instance, branch: defaultBranch, uploaded: branch, base: tip, head, deletions: changed, task: ref.task });
      // PLAN.md is generated from the apply's own plan, so a branch's edit to it would be dropped: say so rather than report success.
      if (changed.includes(`modules/${name}/PLAN.md`)) return refuse("plan_generated", `modules/${name}/PLAN.md is written by apply from the change's own description, so a branch that changes it is refused: restore it to the instance main's version (git checkout origin/main -- modules/${name}/PLAN.md, then commit) and apply again`);
      const had = filesOf(await git.tree(instance, head, `modules/${name}`, 2_000_000), `modules/${name}`);
      if (refused(had)) return had;
      if (!had) return refuse("module_removed", `modules/${name}/ is gone from the branch: a module is turned off on the board's Add page, under Installed`);
      // A branch that leaves only the generated PLAN.md deletes the module's other files without removing the folder.
      if (Object.keys(had).length === 0) return refuse("partial_module", `modules/${name}/ is left with only PLAN.md: a module is removed only by deleting its whole folder, PLAN.md included. A branch that keeps the module must keep manifest.yaml`);
      return await propose.prepare(c.ws, { name, base: tip, files: had, plan: `Applied from \`${branch}\` at ${head} of ${instance}, task ${ref.task}.` }, true);
    } catch (e) {
      return refuse("proposal_unavailable", `the change could not be checked, so nothing was written: ${errText(e).slice(0, 300)}`);
    }
  };

  // A library change and an apply take effect once the module is pinned at the commit that landed; a module proposal is the
  // owner's (its owner tool, no task) or an agent's, whose task must be trusted. Delivered once its expected commit is in the
  // instance's history.
  const family = (prepare: Prepare, pin: boolean) => ({
    args: ProposePrepared,
    prepare,
    send: (w: Parameters<Executor["execute"]>[0], p: ProposePrepared, row: { task_id: string | null }) => send(w, p, row.task_id, pin),
    async status(w: { ws: WorkspaceId }, p: ProposePrepared): Promise<"unknown" | { state: "delivered"; result: unknown }> {
      return (await propose.landed(p).catch(() => false)) ? { state: "delivered", result: await landed(w.ws, p, pin) } : "unknown";
    },
  });
  return {
    propose_module: family(async (ref, c) => (ref && (await k.proposalRefusal(c.ws, ref.task))) ?? propose.prepare(c.ws, c.args), false),
    library_change: family(libraryChange, true),
    agent_new: family(agentNew, true),
    apply: family(applyBranch, true),
  };
}
