// The owner's typed settings changes. The board checks a change and hands it to the kernel (POST /v1/settings/change, the board's key);
// here it is checked again (the gate: known kinds, schema-checked values, what it names exists, no free-form YAML), written as exactly
// the files its kind allows (instance.yaml through the yaml Document API, so comments stay) by the instance repo's code host, and filed as a kernel.apply.
// A change saved in the owner's signed-in board session or through his MCP client's sign-in is his own approval (decided as his account at filing);
// any other filing (an agent's asAgent, the chief of staff's change_settings included) is tiered on its merits by the planner. No model writes the commit.
// An agent's change to itself (self_change) takes the same path, checked and compiled at the main it fetched, filed with the agent as requester.
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { urlSettingProblem } from "../sdk/src/url-setting.ts";
import { hasBounds, numberProblem } from "../sdk/src/number-setting.ts";
import { isRefusal, parseSchedule } from "../sdk/src/schedule.ts";
import { teammateNameProblem } from "../sdk/src/teammate-name.ts";
import { agentTextProblem } from "./agent-text.ts";
import { effortsOf } from "../sdk/src/efforts.ts";
import { MEMORY_MAX, compile, numberBounds } from "../../scripts/modules.ts";
import { loadInputs } from "../../scripts/compiler/inputs.ts";
import { closureOf } from "../../scripts/imports.ts";
import { hostFetch, LIBRARY as LIBRARY_MARKET, LIBRARY_PATH, LIBRARY_URL, remoteModules, withLibrary } from "../../scripts/compiler/sources.ts";
import { libraryAuthority, planDigest, type LibraryAuthority, type Tuple } from "./library-plan.ts";
import { remoteBuild } from "../../scripts/compiler/services.ts";
import { appSharingChanges, authorityDiff, inputLine } from "../../scripts/compiler/authority.ts";
import { BUILDER_IMAGE } from "../../services/computer/builder.ts";
import type { Write } from "./apply.ts";
import { APPLY_PATHS, MODULE_FILE, SETTINGS_PATHS } from "../sdk/src/instance-paths.ts";
import { branchNameOf, branchOf, checkProposal, ProposalRefused, proposalHash } from "./module-proposal.ts";
import { APPS_MOVE, type Requester } from "./records.ts";
import { changeContent } from "./apply-tier.ts";
import { APPS_FILE, appsOf, convertFeedback, moveApps as moveFiles } from "../../scripts/compiler/apps-move.ts";
import type { Validation } from "./module-validate.ts";

/** What the board forwards of the owner's sign-in: his board session token, or his MCP client's bearer and the resource it was minted for. */
export type Credential = { board: string } | { mcp: { token: string; resource: string } };
const isCredential = (c: unknown): c is Credential => {
  const v = c as { board?: unknown; mcp?: { token?: unknown; resource?: unknown } } | null;
  if (!v || typeof v !== "object") return false;
  if (typeof v.board === "string") return v.board.length <= 200;
  return typeof v.mcp?.token === "string" && v.mcp.token.length <= 200 && typeof v.mcp.resource === "string" && v.mcp.resource.length <= 300;
};

export class Refused extends Error { status = 422; }
/** The plan an install was saved from moved (its digest or tuple): the dialog shows the new one. */
export class Moved extends Error { status = 409; }
const SETTINGS_LABEL = "settings-change";
const refuse = (msg: string): never => {
  throw new Refused(msg);
};

type Dict = Record<string, any>;
export type Change = Dict & { kind: string };
/** `self`: the agent filing a change to itself (self_change): its key and live roles. Only it may file the self kinds. */
type Sources = {
  compiled: Dict;
  catalog: Dict[];
  self?: { key: string; roles: string[] };
  skillModule?: (name: string) => string | undefined;
  /** Whether instance.yaml at main lists a module (its bare name): the config's own on/off, which the compiled catalog can be
   * an apply behind. Absent: the catalog's `chosen` alone. */
  listed?: (bare: string, marketplace?: string) => boolean;
  /** This change set writes a file even when the module's own listing is already exactly right: the install's settings (a Library
   * retry carries the values its dialog asked for), or another change beside it. Then a listed-but-off module is repaired by the
   * write that follows, not refused as already on. */
  writes?: boolean;
  /** The text of the file a change replaces, at the main it is written on: a `rules` change is the whole file, and this is what it may not replace with a fragment. Absent: no length check. */
  current?: (path: string) => string | undefined;
  /** A listed connection's switch (`connection_tools`): the check against the kernel's row, its card and its tier (listed-connections.ts). */
  switchConn?: {
    check(b: unknown): Record<string, unknown>;
    card(a: unknown): Record<string, string>;
    tier(a: unknown): { tier: 0 | 1 | 2; rule: string; reason: string };
  };
};
const SELF_KINDS = ["rules", "skill", "skills", "routine_def", "profile"];
const LIBRARY = "modules/library/module.yaml";
const LIBRARY_TEXT = "name: library\ndescription: The agents' own skills and routines.\n";
const PROFILE_MAX = 20_000;
const SKILL_ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/;

const KEY = /^[a-z][a-z0-9_]{0,60}$/;
const AGENT = /^[a-z0-9][a-z0-9-]{0,60}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
// A routine_def key joins onto the agent's key (`<agent>-<key>`): the seed compile allows `_` in a routine key, so this does too.
const ROUTINE_KEY = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const NAME_Q = /^[a-z0-9][a-z0-9-]{0,62}(@[a-z0-9][a-z0-9-]{0,62})?$/;
const SHA = /^[0-9a-f]{40}$/;
const MODEL = /^[A-Za-z0-9~][\w./~:@-]{0,119}$/;
const plain = (s: unknown) => typeof s === "string" && !/[\x00-\x1f\x7f$]/.test(s);
const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
/** An own key of a map (never `constructor` or another prototype key). */
const has = (o: unknown, k: string) => isMap(o) && Object.hasOwn(o, k);
/** A decision line normalised for comparison: lowercased, the leading "- " and trailing `(date, ticket)` tag dropped, whitespace collapsed, word-edge punctuation trimmed. */
const normalise = (line: string) => line.trim().replace(/^-\s+/, "").replace(/\(\s*\d{4}-\d{1,2}-\d{1,2}\s*,\s*[A-Za-z][A-Za-z0-9]*-\d+\s*\)\s*$/, "").toLowerCase().split(/\s+/)
  .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean).join(" ");
const duplicateOf = (decision: string, lines: string[], head: number, end: number) => {
  const key = normalise(decision);
  return lines.find((l, i) => i > head && i < end && /^-\s/.test(l.trim()) && normalise(l) === key);
};
/** The profile with one standing decision under its "Owner decisions" heading (made when missing): `replaces` names the line it supersedes, else it is added at the end; an already-present decision is refused, naming the line. */
export function withDecision(profile: string, decision: string, replaces?: string): string {
  const lines = profile.replace(/\n+$/, "").split("\n");
  const entry = `- ${decision.trim().replace(/^-\s+/, "")}`;
  const done = () => {
    const out = `${lines.join("\n")}\n`;
    // Compile cuts the profile (trimmed) at MEMORY_MAX bytes: a decision past it would be recorded where no agent reads it.
    if (Buffer.byteLength(out.trim()) > MEMORY_MAX) refuse(`profile: with this decision the profile is over ${MEMORY_MAX} bytes, past what agents read: shorten it first (the whole \`text\`)`);
    return out;
  };
  let head = lines.findIndex((l) => /^#{1,6}\s+Owner decisions\s*$/i.test(l));
  const sectionEnd = () => { const e = lines.findIndex((l, i) => i > head && /^#{1,6}\s/.test(l)); return e < 0 ? lines.length : e; };
  if (replaces !== undefined) {
    // Only a decision line in the "Owner decisions" section: the same words elsewhere are other guidance.
    const old = replaces.trim().replace(/^-\s+/, "");
    const at = head < 0 ? -1 : lines.findIndex((l, i) => i > head && i < sectionEnd() && /^-\s/.test(l.trim()) && l.trim().replace(/^-\s+/, "") === old);
    if (at < 0) refuse("profile: the decision `replaces` names isn't under \"Owner decisions\" now: read it again");
    lines[at] = entry;
    return done();
  }
  const dup = head < 0 ? undefined : duplicateOf(decision, lines, head, sectionEnd());
  if (dup !== undefined) refuse(`profile: that decision is already under "Owner decisions" as \`${dup.trim()}\`; to change it, send \`replaces\` with that line`);
  if (head < 0) { if (lines.length && lines.at(-1)!.trim()) lines.push(""); lines.push("## Owner decisions"); head = lines.length - 1; }
  let end = sectionEnd();
  while (end > head + 1 && !lines[end - 1]!.trim()) end--;
  lines.splice(end, 0, ...(end === head + 1 ? ["", entry] : [entry]));
  return done();
}
const only = (ch: Dict, keys: string[]) => Object.keys(ch).every((k) => keys.includes(k)) || refuse(`${ch.kind}: unknown fields (${Object.keys(ch).filter((k) => !keys.includes(k)).join(", ")})`);
const text = (t: unknown, max: number) => (typeof t === "string" && t.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(t)) || refuse(`text must be at most ${max.toLocaleString("en-US")} characters, without control characters`);
const HANDBOOK_MAX = 120_000;
/** A structured setting's value: at most 8 levels (code_review: the object, repos, a repo, by_tier, a tier, on_open, a reviewer, its fields) and 2000 values, keys of letters, digits, _ . - / or *, plain strings (no $). */
/** A plain setting value against its declaration, by the rule compile applies (a declared number sent as text is refused, never skipped). One check for a board save and a Library install's settings. */
function checkSettingValue(key: string, value: unknown, def: Dict | undefined): void {
  const each = [value].flat();
  if ((Array.isArray(value) && value.length > 50) || each.some((v) => !["string", "number", "boolean"].includes(typeof v) || (typeof v === "string" && (v.length > 500 || !plain(v))))) refuse(`${key}: plain values only`);
  if (def?.values && each.some((v) => !def.values.includes(v))) refuse(`${key}: one of ${def.values.join(", ")}`);
  if (def?.type === "url" && urlSettingProblem(value, def.host)) refuse(`${key}: ${urlSettingProblem(value, def.host)}`);
  if (def && hasBounds(def)) {
    const problem = numberProblem(value, def);
    if (problem) refuse(`${key} must be ${problem}`);
  }
  const shape = typeof def?.pattern === "string" ? new RegExp(def.pattern) : undefined;
  if (shape && each.some((v) => !(v === "" && !Array.isArray(value)) && !shape.test(String(v)))) refuse(`${key} must match ${def!.pattern}`);
}

function boundedValue(key: string, v: unknown): void {
  let n = 0;
  const walk = (x: unknown, depth: number): void => {
    if (++n > 2000 || depth > 8) refuse(`${key}: at most 8 levels and 2000 values`);
    if (x === null || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) return;
    if (typeof x === "string") return void ((x.length <= 500 && plain(x)) || refuse(`${key}: plain text of at most 500 characters, no control characters or $`));
    if (Array.isArray(x)) return x.forEach((y) => walk(y, depth + 1));
    if (!isMap(x)) refuse(`${key}: plain values only`);
    for (const [k, y] of Object.entries(x as Dict)) (/^[\w.\/*-]{1,64}$/.test(k) || refuse(`${key}: ${k.slice(0, 40)} isn't a key`), walk(y, depth + 1));
  };
  walk(v, 0);
}
const RULES_MAX = 20_000;

/** One typed change, checked against the compiled config and the module catalog: the shape, the values, and that what it names exists. Throws Refused. */
export function checkTyped(ch: unknown, { compiled, catalog, self, skillModule, listed, writes, switchConn, current }: Sources): void {
  if (!isMap(ch) || typeof ch.kind !== "string") refuse("a change is { kind, ... }");
  const c = ch as Change;
  const me = (key: unknown) => self && key !== self.key && refuse(`${self.key} changes only itself`);
  // A self kind names its filer: a missing or empty `agent` is a bad field, not a cross-agent change.
  const ownAgent = () => (typeof c.agent !== "string" || !c.agent.trim()) && refuse(`${c.kind}: \`agent\` is your own key`);
  const agentsOwn = () => self || refuse(`${c.kind} is an agent's change to itself`);
  const agentOf = (key: unknown, { module = false } = {}) => {
    if (!AGENT.test(String(key))) refuse(`${key} isn't an agent key`);
    const a = (has(compiled?.agents, String(key)) && compiled.agents[String(key)]) || refuse(`there is no agent ${key}`);
    if (module && a.tier === "local") refuse(`${key} is a local agent: its handbook and grants are its modules/${a.module}/ files`);
    return a;
  };
  const moduleOf = (name: unknown) => (NAME.test(String(name)) && catalog.find((m) => m.name === name && !m.browse)) || refuse(`there is no module ${name}`);
  // A module change names `name` (official or local) or `name@marketplace` (third-party): found by both, and one module per
  // name, so turning one on whose bare name is installed from elsewhere is refused.
  const qualified = (id: unknown, on: boolean) => {
    if (!NAME_Q.test(String(id))) refuse(`there is no module ${id}`);
    const [bare, mkt] = String(id).split("@");
    const from = (m: Dict) => String(m.marketplace ?? "aidenhq");
    const m = catalog.find((x) => x.name === bare && from(x) === (mkt ?? "aidenhq")) ?? (mkt ? undefined : catalog.find((x) => x.name === bare && from(x) === "local"));
    if (!m) { const other = catalog.find((x) => x.name === bare); refuse(other && !mkt && from(other) !== "aidenhq" ? `say ${bare}@${from(other)}` : `there is no module ${id}`); }
    // Installed elsewhere, or an official or local module of that name (compile reserves those names whether on or not).
    const taken = on && !m!.enabled && catalog.find((x) => x !== m && x.name === bare && (x.enabled || !x.browse));
    if (taken) refuse(`a module named ${bare} is already ${taken.enabled ? "installed" : "available"} from ${from(taken)}`);
    return m!;
  };
  switch (c.kind) {
    case "setting": {
      only(c, ["kind", "key", "value"]);
      if (!KEY.test(String(c.key)) || /token|secret|password/i.test(c.key)) refuse(`${c.key} isn't a setting the board may change`);
      const def = catalog.find((m) => m.enabled && has(m.settings, c.key))?.settings?.[c.key];
      if (!def && !has(compiled?.settings, c.key)) refuse(`there is no setting ${c.key}`);
      // A setting its module declares `type: object` (settings.code_review) takes a whole map, bounded here; its module checks the shape.
      if (def?.type === "object") return void (isMap(c.value) || refuse(`${c.key} is a map`), boundedValue(c.key, c.value));
      if (def?.entry) {
        const name = (v: unknown) => (isMap(v) ? v[def.entry] : v);
        const list = Array.isArray(c.value) ? c.value : refuse(`${c.key} is a list of entries`);
        if (list.length > 50 || list.some((v) => typeof name(v) !== "string")) refuse(`${c.key}: at most 50 entries, each a name or a map with its ${def.entry}`);
        return void boundedValue(c.key, c.value);
      }
      return void checkSettingValue(c.key, c.value, def);
    }
    case "agent": {
      only(c, ["kind", "agent", "field", "value"]);
      const a = agentOf(c.agent);
      // How the agent is described and routed, handled before the value map so a refusal names the rule (kernel/src/agent-text.ts, shared with compile).
      if (c.field === "title" || c.field === "description") {
        const bad = agentTextProblem(c.field, c.value);
        if (bad) refuse(`${c.agent}.${c.field}: ${bad}`);
        return;
      }
      const okFor = ({ model: (v: unknown) => typeof v === "string" && MODEL.test(v), reasoning_effort: (v: unknown) => typeof v === "string" && /^[a-z]{1,20}$/.test(v), heartbeat: (v: unknown) => v === false || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 24), max_parallel: (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10, name: (v: unknown) => typeof v === "string" } as Record<string, (v: unknown) => boolean>);
      const ok = Object.hasOwn(okFor, c.field) ? okFor[c.field] : undefined;
      if (!ok) refuse(`${c.field} isn't an agent field the board may change`);
      if (c.field === "heartbeat" && (a.team || a.member_of)) refuse(`${c.agent} is on a team: a team's agents have no heartbeat of their own`);
      const efforts = c.field === "reasoning_effort" ? effortsOf(a.engine) : undefined;
      if (efforts && !efforts.includes(String(c.value))) refuse(`${c.agent}'s effort is one of ${efforts.join(", ")}`);
      if (c.field === "name") {
        if (!a.teammate || a.team || a.member_of) refuse(`${c.agent} isn't a teammate: only a teammate is renamed`);
        const bad = teammateNameProblem(c.value, String(c.agent), Object.fromEntries(Object.entries<Dict>(compiled?.agents ?? {}).map(([k, x]) => [k, { name: String(x.name ?? "") }])));
        if (bad) refuse(bad);
      }
      if (!ok!(c.value)) refuse(`${c.agent}.${c.field} can't be ${JSON.stringify(c.value)}`);
      return;
    }
    case "module": {
      only(c, ["kind", "name", "on", "sha", "source", "inputs"]);
      if (c.inputs !== undefined && !(c.sha !== undefined && isMap(c.inputs) && Object.values(c.inputs).every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)))) refuse("inputs are a pinned third-party module's saved build inputs");
      if (c.name === "kernel" || typeof c.on !== "boolean") refuse("a module is turned on or off");
      if (c.sha !== undefined && !(c.on && String(c.name).includes("@") && SHA.test(String(c.sha)))) refuse("sha pins a third-party module (name@marketplace) as it is turned on");
      const m = qualified(c.name, c.on);
      const bare = String(c.name).split("@")[0]!;
      const mktOf = String(c.name).includes("@") ? String(c.name).split("@")[1] : undefined;
      const inYaml = listed?.(bare, mktOf) === true;
      // instance.yaml at main already lists it, but the last apply never brought it up (the catalog has it off). If nothing in this
      // change set writes a file, the config text is identical, so the write would be empty and the module would stay off: name the
      // state. A Library retry that carries the settings its last attempt lacked (or a batch with another real change) is the
      // repair: it writes, and the apply that follows starts the module.
      const repair = c.on && inYaml && !m.enabled && writes === true;
      if (c.on && inYaml && !m.enabled && !repair)
        refuse(`${bare} is already listed in instance.yaml modules:, but the last apply did not bring it up (the module list shows it off). Re-apply once main moves (a fix or a revert); if the apply that failed is held, run ops/apply-config.sh --force from the host shell. A plain turn-on can't start it, because the config already says on.`);
      if (!repair && (c.on ? Boolean(m.chosen) || inYaml : !m.chosen && !inYaml)) refuse(`${c.name} is already ${c.on ? "on" : "off"}`);
      if (c.source !== undefined) {
        const at = isMap(m.at) ? m.at : {};
        if (c.sha === undefined || !isMap(c.source) || Object.keys(c.source).sort().join() !== "path,url" || c.source.url !== at.url || c.source.path !== (at.path ?? "")) refuse(`source is where the catalog lists ${c.name}, with its sha`);
      }
      return;
    }
    case "routine": {
      only(c, ["kind", "routine", "field", "value"]);
      if (!KEY.test(String(c.routine).replace(/-/g, "_")) || !has(compiled?.routines, c.routine)) refuse(`there is no routine ${c.routine}`);
      const v = c.value;
      const schedule = (s: unknown) => isMap(s) && Object.keys(s).every((k) => ["schedule", "timezone", "label"].includes(k)) && typeof s.schedule === "string" && s.schedule.length <= 200 && !isRefusal(parseSchedule(s.schedule)) && (s.timezone == null || (typeof s.timezone === "string" && /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$|^UTC$/.test(s.timezone))) && (s.label == null || (plain(s.label) && s.label.length <= 60));
      const okFor = ({ schedules: () => Array.isArray(v) && v.length <= 10 && v.every(schedule), model: () => v === null || (typeof v === "string" && MODEL.test(v)) } as Record<string, () => boolean>);
      const ok = Object.hasOwn(okFor, c.field) ? okFor[c.field] : undefined;
      if (!ok) refuse(`${c.field} isn't a routine field the board may change`);
      if (!ok!()) refuse(`${c.routine}.${c.field} can't be ${JSON.stringify(v).slice(0, 200)}`);
      return;
    }
    case "rules": {
      only(c, ["kind", "agent", "text"]);
      ownAgent();
      me(c.agent);
      const a = agentOf(c.agent);
      text(c.text, a.tier === "local" ? HANDBOOK_MAX : RULES_MAX);
      if (a.tier === "local" && !c.text.trim()) refuse("a local agent's handbook can't be empty");
      if (a.tier === "local" && /^---\s*\n/.test(c.text)) refuse("a handbook has no frontmatter: identity is in module.yaml");
      // A rules change replaces the whole file, so a payload that is a fragment would silently drop the rest of it (the
      // untrusted-content and privacy safeguards included). The same path the plan writes names the file this text replaces.
      // A module agent's blank payload is the explicit clear of its instance rules (planFiles writes null), not a partial paste.
      const [rulesPath] = PATHS.rules!(c, localOfIn(compiled), () => undefined);
      const was = current?.(rulesPath!);
      if (was !== undefined && !(a.tier !== "local" && !c.text.trim()) && c.text.length * 2 < was.length)
        refuse(`rules: the text is under half your current handbook's ${was.length.toLocaleString("en-US")} characters: a rules change sends the whole file with the one line changed, never only the new section`);
      return;
    }
    case "skill": {
      agentsOwn();
      only(c, ["kind", "name", "text"]);
      if (!NAME.test(String(c.name))) refuse(`${c.name} isn't a skill name (a-z, 0-9 and -)`);
      // Library skills only: a name another module ships would be a second, unused skill, since an agent's skills are copied from each skill's own module folder.
      const name = String(c.name);
      const owners = Object.keys(compiled?.skills ?? {}).map((id) => id.split(".")).filter(([m, n]) => m !== "library" && n === name).map(([m]) => m!);
      const module = owners.sort()[0] ?? skillModule?.(name);
      if (module) refuse(`skill ${name} is module ${module}'s: modules/${module}/skills/${name}/SKILL.md is a module skill, and an official module's skill changes only upstream, as a product issue (a self_change writes library skills only)`);
      text(c.text, RULES_MAX);
      return;
    }
    case "skills": {
      agentsOwn();
      only(c, ["kind", "agent", "add", "remove"]);
      ownAgent();
      me(c.agent);
      agentOf(c.agent);
      const ids = (v: unknown) => v == null || (Array.isArray(v) && v.length <= 50 && v.every((id) => typeof id === "string" && SKILL_ID.test(id))) || refuse("add and remove are lists of skill ids (<module>.<name>)");
      ids(c.add), ids(c.remove);
      if (![...(c.add ?? []), ...(c.remove ?? [])].length) refuse("skills: add or remove at least one skill");
      return;
    }
    case "all_skills": {
      // The every-agent list (overrides.all.skills.add); compile fails a skill some agent lacks the grants for, and the planner's card lists each agent that newly gets it.
      only(c, ["kind", "add", "remove"]);
      const ids = (v: unknown) => v == null || (Array.isArray(v) && v.length <= 50 && v.every((id) => typeof id === "string" && SKILL_ID.test(id))) || refuse("add and remove are lists of skill ids (<module>.<name>)");
      ids(c.add), ids(c.remove);
      if (![...(c.add ?? []), ...(c.remove ?? [])].length) refuse("all_skills: add or remove at least one skill");
      for (const id of c.add ?? []) has(compiled?.skills, id) || refuse(`there is no skill ${id}`);
      return;
    }
    case "routine_def": {
      agentsOwn();
      only(c, ["kind", "key", "routine", "delete"]);
      if (!ROUTINE_KEY.test(String(c.key))) refuse(`${c.key} isn't a routine key (a-z, 0-9, _ and -, at most 40 characters)`);
      if ((c.delete === true) === isMap(c.routine) || (c.delete != null && c.delete !== true)) refuse("routine_def: a routine, or delete: true");
      const full = `${self!.key}-${c.key}`, had = has(compiled?.routines, full) ? compiled.routines[full] : undefined;
      if (had && had.tier !== "local") refuse(`routine key ${full} is a product routine`);
      // The declaration the write lands on, even a dormant one (`when: { module }` off) the compiled set leaves out: its
      // `agent` says whose it is, and an official module's is a product routine whatever its `when`.
      const declared = catalog.find((x) => !x.browse && Array.isArray(x.routines) && x.routines.includes(full));
      if (declared?.tier === "official") refuse(`routine key ${full} is a product routine`);
      const entry = ((): Dict | undefined => {
        if (!declared) return undefined;
        const text = current?.(`modules/${String(declared.name)}/module.yaml`);
        if (text === undefined) return undefined;
        try {
          const doc: unknown = YAML.parse(text);
          const r = isMap(doc) && isMap(doc.routines) ? doc.routines[full] : undefined;
          return isMap(r) ? r : undefined;
        } catch { return undefined; }
      })();
      const owner = (isMap(had) && had.agent) || entry?.agent;
      if (owner && owner !== self!.key) refuse(`routine ${full} belongs to ${owner}`);
      return;
    }
    case "profile": {
      agentsOwn();
      only(c, ["kind", "text", "decision", "replaces"]);
      if (!self!.roles.includes("kernel.fleet-admin")) refuse("only kernel.fleet-admin (Aiden) changes the owner profile: ask Aiden");
      // The whole profile, or one decision written into the profile as it is at the base, so a decision recorded meanwhile is never overwritten.
      if ((c.text === undefined) === (c.decision === undefined)) refuse("profile: the whole `text`, or one `decision` (with `replaces`, the line it supersedes)");
      if (c.text !== undefined) {
        text(c.text, PROFILE_MAX);
        if (Buffer.byteLength(c.text) > PROFILE_MAX) refuse(`the owner profile is at most ${PROFILE_MAX} bytes`);
        if (c.replaces !== undefined) refuse("profile: `replaces` goes with a `decision`");
      }
      for (const f of ["decision", "replaces"]) if (c[f] !== undefined && !(typeof c[f] === "string" && c[f].trim() && c[f].length <= 500 && !/[\n\r]/.test(c[f]))) refuse(`profile: ${f} is one line of at most 500 characters`);
      return;
    }
    case "handbook": {
      only(c, ["kind", "agent", "text"]);
      agentOf(c.agent, { module: true });
      text(c.text, HANDBOOK_MAX);
      if (!c.text.trim()) refuse("a handbook can't be empty");
      return;
    }
    case "unfork": {
      only(c, ["kind", "agent"]);
      agentOf(c.agent, { module: true });
      return;
    }
    case "pin": {
      only(c, ["kind", "name", "sha"]);
      moduleOf(c.name);
      if (c.sha !== null && !SHA.test(String(c.sha))) refuse("a pin is a 40-character commit, or null to follow the marketplace");
      return;
    }
    case "marketplace": {
      only(c, ["kind", "op", "name", "source", "sha"]);
      if (!NAME.test(String(c.name))) refuse(`${c.name} isn't a marketplace name`);
      if (c.op === "add" && c.name === "local") refuse("local names the instance's own modules: give the marketplace another name");
      if (!["add", "update", "remove"].includes(c.op)) refuse("a marketplace is added, updated or removed");
      if (c.op === "add" && !(isMap(c.source) && Object.keys(c.source).length === 2 && c.source.source === "github" && /^[\w.-]+\/[\w.-]+$/.test(String(c.source.repo)))) refuse("a marketplace comes from a GitHub owner/repo");
      if (c.op !== "remove" && !SHA.test(String(c.sha))) refuse("a marketplace is pinned at a 40-character commit");
      if (c.op !== "add" && c.source != null) refuse("only adding names the source");
      if (c.op === "remove" && c.sha != null) refuse("removing takes no sha");
      return;
    }
    case "grants": {
      only(c, ["kind", "agent", "connection", "tools"]);
      agentOf(c.agent, { module: true });
      const conn = (KEY.test(String(c.connection)) && has(compiled?.mcp_servers, c.connection) && compiled.mcp_servers[c.connection]) || refuse(`there is no connection ${c.connection}`);
      const all = [...(conn.tools?.read ?? []), ...(conn.tools?.write ?? []), ...(conn.tools?.destructive ?? [])];
      if (c.tools !== null && (!Array.isArray(c.tools) || c.tools.length > 200 || c.tools.some((t: unknown) => !all.includes(t)) || new Set(c.tools).size !== c.tools.length)) refuse(`${c.connection}: tools it declares, each once`);
      return;
    }
    case "connection_tools": {
      // An agent's switch of a listed connection's tools: checked against the kernel's row and its discovered schemas, never
      // instance.yaml. The card and tier are the switch's own (listed-connections.ts), and the tier is in the plan below.
      only(c, ["kind", "name", "base", "tools_on", "tools_off", "all_read"]);
      const check = switchConn?.check ?? refuse("connection_tools is unavailable: no connection list on this kernel");
      const a = check(c);
      if (c.base !== undefined && a.base !== c.base) refuse(`${c.name} changed since you read it: read its tools again and switch them`);
      return;
    }
    default:
      refuse(`${c.kind} isn't a change the board may make`);
  }
}

export const blobSha = (t: string) => createHash("sha1").update(`blob ${Buffer.byteLength(t)}\0`).update(t).digest("hex");

/** An edited instance.yaml as text: no re-folding of long lines, and flow spacing ({ a } or {a}) kept as the file had it, so the diff is only the changed lines. */
export function yamlText(doc: YAML.Document, docText: string): string {
  const flat = (l: string) => l.replace(/([[{]) +/g, "$1").replace(/ +([\]}])/g, "$1");
  const had = new Map(docText.split("\n").map((l) => [flat(l), l]));
  return doc.toString({ lineWidth: 0 }).split("\n").map((l) => had.get(flat(l)) ?? l).join("\n");
}

type LocalOf = (key: string) => string | undefined;
/** The module whose module.yaml declares a routine (its joined `<agent>-<key>`), else undefined (a new library routine). */
type RoutineOf = (full: string) => string | undefined;
type TeamOf = (key: string) => { team: string; record: boolean } | undefined;
const routinePath = (full: string, routineOf: RoutineOf) => `modules/${routineOf(full) ?? "library"}/module.yaml`;
const PATHS: Record<string, (ch: Change, localOf: LocalOf, routineOf: RoutineOf) => string[]> = {
  setting: () => ["instance.yaml"],
  agent: () => ["instance.yaml"],
  module: () => ["instance.yaml"],
  routine: () => ["instance.yaml"],
  pin: () => ["instance.yaml"],
  inputs: () => ["instance.yaml"],
  marketplace: () => ["instance.yaml"],
  grants: () => ["instance.yaml"],
  rules: (ch, localOf) => [localOf(ch.agent) ? `modules/${localOf(ch.agent)}/agents/${ch.agent}/AGENTS.md` : `agents/${ch.agent}.md`],
  skill: (ch) => [`modules/library/skills/${ch.name}/SKILL.md`, LIBRARY],
  skills: () => ["instance.yaml"],
  all_skills: () => ["instance.yaml"],
  // A routine already declared (a seeded "Improve <name>" in the agent's own module) is edited where it lives; a new one goes to the library.
  routine_def: (ch, _localOf, routineOf) => [routinePath(`${ch.agent}-${ch.key}`, routineOf)],
  profile: () => ["owner/profile.md"],
  handbook: (ch) => [`agents/${ch.agent}/AGENTS.md`, "instance.yaml"],
  unfork: (ch) => [`agents/${ch.agent}/AGENTS.md`, "instance.yaml"],
  // A listed connection's switch writes the kernel's row (listed-connections.ts), no file of the instance repo.
  connection_tools: () => [],
};
/** The local module an agent's key belongs to (its handbook is its module's file), else undefined (a module agent's instance rules). */
const localOfIn = (compiled: Dict) => (key: string) => (has(compiled.agents, key) && compiled.agents[key].tier === "local" ? String(compiled.agents[key].module) : undefined);
/** The local module whose module.yaml declares a joined routine key, else undefined (a routine no local module declares: a new
 * library routine). The catalog lists every declared key, a dormant one included (`when: { module }` off): routing by it
 * keeps an inactive declaration reachable, so its ownership is checked against the declaration itself, not the compiled set. */
const routineOfIn = (catalog: Dict[]) => (full: string) => {
  const m = catalog.find((x) => !x.browse && Array.isArray(x.routines) && x.routines.includes(full));
  return m && m.tier === "local" ? String(m.name) : undefined;
};
const allowedPaths = (changes: Change[], localOf: LocalOf, routineOf: RoutineOf = () => undefined) => [...new Set(changes.flatMap((ch) => ((Object.hasOwn(PATHS, ch.kind) && PATHS[ch.kind]) || refuse(`${ch.kind} writes nothing`))(ch, localOf, routineOf)))].sort();

const entryId = (item: unknown) => String(YAML.isMap(item) ? item.get("id") : YAML.isScalar(item) ? item.value : isMap(item) ? item.id : item);
const entryName = (item: unknown) => entryId(item).split("@")[0];
/** Whether instance.yaml's `modules:` lists a module (the config's own on/off, which the compiled catalog can lag): a bare name, or
 * for a third-party one `name@marketplace`. The entry and the query must name the same marketplace: `notes` (official) and
 * `notes@acme` are different modules, so neither listing answers for the other. */
export const listsModule = (text: string | undefined, bare: string, mkt?: string): boolean => {
  if (!text) return false;
  const inst = YAML.parse(text) ?? {};
  return (Array.isArray(inst.modules) ? inst.modules : []).some((m: unknown) => {
    const [name, from = "aidenhq"] = entryId(m).split("@");
    if (name !== bare) return false;
    const query = mkt ?? "aidenhq";
    return from === query;
  });
};

/** The files these changes write, from the files as they are (`read(path)`): path → new text, or null to delete. instance.yaml is edited through the yaml Document API, so its comments stay; emptied maps and lists are dropped, so a change and its undo leave it as it was.
 * `bundle`: the default module set, whose members a turn-off also lists in `modules_removed` so an upgrade never adds them back. */
export function planFiles(changes: Change[], { read, localOf, routineOf = () => undefined, teamOf, moduleHandbook, bundle }: { read: (p: string) => string | undefined; localOf: LocalOf; routineOf?: RoutineOf; teamOf: TeamOf; moduleHandbook: (key: string) => string | undefined; bundle: string[] }): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const current = (p: string) => (out.has(p) ? (out.get(p) ?? undefined) : read(p));
  const docText = changes.some((ch) => PATHS[ch.kind]?.(ch, localOf, routineOf).includes("instance.yaml")) ? (current("instance.yaml") ?? refuse("the instance repo has no instance.yaml")) : "{}\n";
  const doc = YAML.parseDocument(docText);
  if (doc.errors.length) refuse(`instance.yaml doesn't parse (${doc.errors[0]!.message.split("\n")[0]})`);
  let yamlTouched = false;
  const set = (path: string[], v: unknown) => ((yamlTouched = true), doc.setIn(path, doc.createNode(v)));
  const drop = (path: string[]) => {
    yamlTouched = true;
    doc.deleteIn(path);
    for (let p = path.slice(0, -1); p.length; p = p.slice(0, -1)) {
      const n = doc.getIn(p, true);
      if (YAML.isMap(n) && !n.items.length) doc.deleteIn(p);
      else break;
    }
  };
  const seq = (key: string): YAML.YAMLSeq => {
    const n = doc.get(key, true);
    if (n == null) return (set([key], []), doc.get(key, true) as YAML.YAMLSeq);
    return YAML.isSeq(n) ? n : refuse(`instance.yaml ${key}: must be a list`);
  };
  const dropEmpty = (key: string) => { const n = doc.get(key, true); if (YAML.isSeq(n) && !n.items.length) doc.delete(key); };
  // A team record's agent-level settings are its team's `defaults`, a member's its entry under the team, any other agent's its override (compile refuses overrides on a team record).
  const fieldsOf = (key: string) => {
    const t = teamOf(key);
    return t ? (t.record ? ["teams", t.team, "defaults"] : ["teams", t.team, "members", key]) : ["overrides", "agents", key];
  };
  const forkOf = (key: string) => doc.getIn(["overrides", "agents", key, "handbook_fork"]);
  for (const ch of changes) {
    switch (ch.kind) {
      case "setting":
        set(["settings", ch.key], ch.value);
        break;
      case "agent":
        // A title or description is written as checked: trimmed, one line (kernel/src/agent-text.ts); every other field as it is.
        set([...fieldsOf(ch.agent), ch.field], ch.field === "title" || ch.field === "description" ? String(ch.value).trim() : ch.value);
        break;
      case "routine":
        if (ch.value === null) drop(["overrides", "routines", ch.routine, ch.field]);
        else set(["overrides", "routines", ch.routine, ch.field], ch.value);
        break;
      case "grants":
        if (ch.tools === null) drop(["overrides", "agents", ch.agent, "connections", ch.connection]);
        else set(["overrides", "agents", ch.agent, "connections", ch.connection], ch.tools);
        break;
      case "module": {
        const bare = ch.name.split("@")[0]!;
        const s = seq("modules");
        const i = s.items.findIndex((x) => entryName(x) === bare);
        if (ch.on && i < 0) s.items.push(doc.createNode(ch.sha ? { id: ch.name, sha: ch.sha, ...(ch.source ? { source: ch.source } : {}), ...(ch.inputs ? { inputs: ch.inputs } : {}) } : ch.name));
        if (!ch.on && i >= 0) s.items.splice(i, 1);
        // modules_removed: a default module the owner turned off stays off across upgrades; turning it on takes it off the list.
        const removed = seq("modules_removed");
        const j = removed.items.findIndex((x) => entryId(x) === bare);
        if (ch.on && j >= 0) removed.items.splice(j, 1);
        if (!ch.on && j < 0 && bundle.includes(bare)) removed.items.push(doc.createNode(bare));
        dropEmpty("modules_removed");
        yamlTouched = true;
        break;
      }
      case "inputs": {
        const s = seq("modules");
        const i = s.items.findIndex((x) => entryName(x) === ch.name.split("@")[0]);
        if (i < 0) refuse(`${ch.name} isn't listed in instance.yaml modules:`);
        s.items[i] = doc.createNode({ id: entryId(s.items[i]), sha: ch.sha, source: ch.source, inputs: ch.inputs });
        yamlTouched = true;
        break;
      }
      case "pin": {
        const s = seq("modules");
        const i = s.items.findIndex((x) => entryName(x) === ch.name);
        if (i < 0) refuse(`${ch.name} isn't listed in instance.yaml modules: (turn it on first)`);
        if (YAML.isMap(s.items[i]) && (s.items[i] as YAML.YAMLMap).get("fork") != null) refuse(`${ch.name} runs a fork: drop the fork before pinning it`);
        const id = entryId(s.items[i]);
        const source = YAML.isMap(s.items[i]) ? (s.items[i] as YAML.YAMLMap).toJSON().source : undefined;
        s.items[i] = doc.createNode(ch.sha ? { id, sha: ch.sha, ...(source ? { source } : {}) } : id);
        yamlTouched = true;
        break;
      }
      case "marketplace": {
        const s = seq("marketplaces");
        const i = s.items.findIndex((x) => YAML.isMap(x) && x.get("name") === ch.name);
        if (ch.op === "add") {
          if (i >= 0) refuse(`marketplace ${ch.name} is already configured`);
          s.items.push(doc.createNode({ name: ch.name, source: ch.source, sha: ch.sha }));
        } else if (i < 0 && ch.name === LIBRARY_MARKET && ch.op === "update") {
          // The product's default library: its first update writes the canonical entry, which from then on wins over the default.
          s.items.push(doc.createNode({ name: LIBRARY_MARKET, source: { source: "git-subdir", url: LIBRARY_URL, path: LIBRARY_PATH }, sha: ch.sha }));
        } else if (i < 0) refuse(`there is no marketplace ${ch.name}`);
        else if (ch.op === "update") (s.items[i] as YAML.YAMLMap).set("sha", ch.sha);
        else s.items.splice(i, 1);
        dropEmpty("marketplaces");
        yamlTouched = true;
        break;
      }
      case "rules": {
        const [p] = PATHS.rules!(ch, localOf, () => undefined);
        out.set(p!, !localOf(ch.agent) && !ch.text.trim() ? null : ch.text.endsWith("\n") ? ch.text : `${ch.text}\n`);
        break;
      }
      case "handbook": {
        if (forkOf(ch.agent) == null) {
          const t = moduleHandbook(ch.agent) ?? refuse(`can't read ${ch.agent}'s module handbook to fork it`);
          set(["overrides", "agents", ch.agent, "handbook_fork"], blobSha(t));
        }
        out.set(`agents/${ch.agent}/AGENTS.md`, ch.text.endsWith("\n") ? ch.text : `${ch.text}\n`);
        break;
      }
      case "skill": {
        const path = `modules/library/skills/${ch.name}/SKILL.md`;
        const next = ch.text.endsWith("\n") ? ch.text : `${ch.text}\n`;
        if (current(path) !== next) out.set(path, next);
        if (current(LIBRARY) === undefined) out.set(LIBRARY, LIBRARY_TEXT);
        break;
      }
      case "skills": {
        const at = ["overrides", "agents", ch.agent, "skills"];
        const was = (doc.getIn(at) as YAML.YAMLMap | undefined)?.toJSON?.() ?? {};
        const [add, remove] = [new Set<string>(ch.add ?? []), new Set<string>(ch.remove ?? [])];
        const next = { add: [...new Set([...(was.add ?? []), ...add])].filter((id) => !remove.has(id)), remove: [...new Set([...(was.remove ?? []), ...remove])].filter((id) => !add.has(id)) };
        const v = Object.fromEntries(Object.entries(next).filter(([, l]) => l.length));
        if (Object.keys(v).length) set(at, v);
        else drop(at);
        break;
      }
      case "all_skills": {
        const at = ["overrides", "all", "skills", "add"];
        const was = ((doc.getIn(at) as YAML.YAMLSeq | undefined)?.toJSON?.() ?? []) as string[];
        const next = [...new Set([...was, ...(ch.add ?? [])])].filter((id) => !(ch.remove ?? []).includes(id));
        // An empty section (`overrides:` with nothing under it) is a null node a path can't pass through: replace it.
        for (let n = 1; n < at.length; n++) if (doc.hasIn(at.slice(0, n)) && !YAML.isCollection(doc.getIn(at.slice(0, n), true))) doc.deleteIn(at.slice(0, n));
        if (next.length) set(at, next);
        else drop(at);
        break;
      }
      case "routine_def": {
        const full = `${ch.agent}-${ch.key}`;
        // The module that already declares it (a seeded "Improve <name>" lives in the agent's own module); else the library.
        const path = routinePath(full, routineOf);
        const text = current(path) ?? (path === LIBRARY ? LIBRARY_TEXT : refuse(`modules/${routineOf(full)}/module.yaml is missing`));
        const lib = YAML.parseDocument(text);
        if (lib.errors.length) refuse(`${path} doesn't parse`);
        if (ch.delete) {
          if (!lib.hasIn(["routines", full])) refuse(`there is no routine ${full}`);
          lib.deleteIn(["routines", full]);
          const rs = lib.get("routines", true);
          if (YAML.isMap(rs) && !rs.items.length) lib.delete("routines");
        } else lib.setIn(["routines", full], lib.createNode({ ...ch.routine, agent: ch.agent }));
        out.set(path, lib.toString({ lineWidth: 0 }));
        break;
      }
      case "profile":
        out.set("owner/profile.md", ch.decision !== undefined ? withDecision(current("owner/profile.md") ?? "", ch.decision, ch.replaces) : ch.text.endsWith("\n") ? ch.text : `${ch.text}\n`);
        break;
      case "unfork":
        if (forkOf(ch.agent) == null && current(`agents/${ch.agent}/AGENTS.md`) === undefined) refuse(`${ch.agent}'s handbook isn't forked`);
        drop(["overrides", "agents", ch.agent, "handbook_fork"]);
        out.set(`agents/${ch.agent}/AGENTS.md`, null);
        break;
      default:
        refuse(`${ch.kind} isn't a change the board may make`);
    }
  }
  if (yamlTouched) {
    const o = doc.get("overrides", true);
    if (YAML.isMap(o) && !o.items.length) doc.delete("overrides");
    out.set("instance.yaml", yamlText(doc, docText));
  }
  for (const [p, t] of out) if (t === (read(p) ?? null)) out.delete(p);
  return out;
}

type SettingsDeps = {
  product: string; configDir: string;
  /** The compiler closure's stamp when this kernel loaded it (main.ts records it at start; compilerStamp); absent, the live checkout's own. */
  startStamp?: string;
  /** Whether an apply holds the host's write lock now (applyLockHeld); absent, the stamp alone. */
  applying?: () => boolean;
  instanceRepo: () => string | undefined;
  main: (paths: string[]) => Promise<{ base: string; texts: Map<string, string> }>;
  tree: (base: string, to: string) => Promise<void>;
  task: (id: string) => Promise<Dict | undefined>;
  owner: () => Promise<string>;
  filed: (task: string) => boolean;
  write: (w: Write) => Promise<{ sha: string }>;
  file: (args: { repo: string; branch: string; sha: string }, task: string, requester?: Requester, owner?: { account: string; via: string }) => Promise<{ id: string; tier: number; state: string }>;
  /** A connection_tools change's record (kernel `connection.tools`, listed-connections.ts): it writes the kernel's row, not the instance repo. */
  fileTools?: (args: unknown, task: string, requester: Requester) => Promise<{ id: string; tier: number; state: string }>;
  /** The check, card and tier of a connection_tools change (listed-connections.ts). */
  switchConn?: Sources["switchConn"];
  /** An agent's open kernel.apply on this task with this change's own content key (the in-flight guard): its card and the main it was written on, never a second one. */
  open?: (task: string, content: string) => { record: string; tier: number; state: string; sha: string; base?: string } | undefined;
  /** Closes an open card the same change supersedes (its base moved on): it can no longer land, so the change is filed on the new main. */
  supersede?: (id: string, text: string) => boolean;
  /** propose_module's view of the instance's own applies: each one's branch, state and sha (a retry finds its card, a re-proposal its predecessor), and closing an open one. */
  proposals?: { list: () => { id: string; branch: string; state: string; tier: number; sha: string }[]; close: (id: string, text: string) => boolean };
  /** An app's code as github.publish_app (propose_module's `app_files`): written to the app's own repo as a pull request once the AI reviewer approves it. */
  publishApp?: (args: { repo: string; branch: string; title: string; body: string; files: { path: string; text: string }[]; delete?: string[]; base?: string; seed?: string }, task: string) => Promise<{ id: string; tier: number; state: string }>;
  /** The owner's board connections and their tools now (listed-connections.ts): what a module's `name?` may name. */
  listed?: () => Record<string, string[]>;
  /** An app's own repository at its default branch (app-repo.ts): its head and files, and a proposed tree's change set against it. */
  appRepo?: ReturnType<typeof import("./app-repo.ts").createAppRepo>;
  /** The ready admin account (every admin is an owner) behind a credential, or undefined: an ended, revoked, unknown or non-admin one. */
  credentialAccount: (c: Credential) => Promise<string | undefined>;
  /** The active model provider's id (provider.json): its module is never turned off while it is the active one. */
  provider?: () => string;
  /** A module's own check of settings about to be filed (module.yaml `validate:`, module-validate.ts): the hook the board's save asks. */
  validate?: (module: string, settings: Record<string, unknown>) => Promise<Validation>;
  /** The module providing provider `id` (config/providers.json), or undefined: read here and again at the apply (apply.ts). */
  providerModule?: (id: string) => string | undefined;
  log?: (msg: string, f?: Record<string, unknown>) => void;
};

/** Every file under `root` as paths relative to it; none when it isn't there. (The tree is checked out from git without symlinks, so a link never reaches a proposal's file list or is replaced.) */
function filesUnder(root: string, rel = ""): string[] {
  if (!existsSync(join(root, rel))) return [];
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
    const at = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? filesUnder(root, at) : [at];
  });
}

/**
 * A compile that can't be taken now: the checkout no longer holds the compiler the kernel loaded (an apply detached it to a new
 * pin), so its manifests are the new pin's while the compiler is the old one. Retryable, never the compiler's refusal.
 */
export class Applying extends Error {
  status = 503;
  retry_after_s = 30;
  constructor() { super("an apply is running, retry shortly"); }
}

/**
 * Whether an apply holds the host's write lock now (data/apply.lock, ops/apply-config.sh). The lock covers the whole apply,
 * detach included, so a settings compile that sees it taken must not read the tree: git writes the working files before it moves
 * HEAD, so between the two the closure stamp still names the old compiler over the new manifests. `undefined`: no probe here (no
 * data dir, or no flock), which falls back to the stamp alone.
 */
export const applyLockHeld = (dir: string): (() => boolean) | undefined => {
  const lock = join(dir, "data", "apply.lock");
  if (!existsSync(lock)) return undefined;
  return () => {
    // ignore: a probe that can't run at all (no flock) leaves the stamp as the guard: not "held"
    try { execFileSync("flock", ["-n", lock, "true"], { stdio: "ignore" }); return false; } catch (e) { return (e as { status?: unknown }).status !== undefined; }
  };
};

/**
 * The identity of the compiler a kernel imports at start: every file its closure reads (its own modules and what they import,
 * transitively, `scripts/imports.ts`), by content. An apply only restarts the kernel when that closure changed
 * (`ops/apply-config-work.sh` kernelInputs), so two pins sharing a stamp compile identically: a checkout at another commit with
 * the same stamp is safe to compile with this kernel's compiler (a README move, a manifest-only pin), and one with another stamp
 * is mid-apply and must not be. Content, not `HEAD`: git updates a working tree before `HEAD`, so a checkout being detached reads
 * its old `HEAD` over the new files for a moment, and the stamp catches that where a revision comparison would not.
 */
export function compilerStamp(product: string): string {
  // ignore: a checkout without the compiler's files has no stamp, and never equals one this kernel was loaded from
  try {
    const hash = createHash("sha256");
    // The files the compiler reads by path rather than by import (scripts/modules.ts kernelJson, CODEHOST_SCHEMA): a pin that
    // changes one mid-apply must refuse like a compiler change, and a pin that leaves all of them identical need not.
    for (const f of ["kernel/settings.json", "kernel/defaults.json", ...filesUnder(join(product, "kernel", "schemas")).map((p) => `kernel/schemas/${p}`)]) {
      hash.update(f);
      hash.update("\0");
      hash.update(readFileSync(join(product, f)));
      hash.update("\0");
    }
    for (const f of closureOf(product, "scripts/modules.ts")) {
      hash.update(f);
      hash.update("\0");
      hash.update(readFileSync(join(product, f)));
      hash.update("\0");
    }
    return hash.digest("hex");
  } catch { return ""; }
}
/** The product commit the compiler in this checkout was loaded from (scripts/compiler/inputs.ts), or undefined without a git checkout. */
export const compilerRevision = (product: string) => loadInputs(product).revision;
/**
 * A compile taken only while the checkout still holds the compiler this kernel imported. `startStamp`: the closure's stamp when
 * the kernel loaded it (compilerStamp; absent, the compiler is the live checkout's own, so no guard). The stamp is checked before
 * the compile, again even when it throws (a manifest read mid-move must not become "the instance doesn't compile"), and after
 * the compile (the manifests were read over it, so a move mid-compile discards the answer).
 */
export const compileTree = (product: string, dir: string, startStamp?: string, run: () => ReturnType<typeof compile> = () => compile(product, dir, loadInputs(product)), locked?: () => boolean) => {
  const moved = () => locked?.() === true || (startStamp !== undefined && compilerStamp(product) !== startStamp);
  if (moved()) throw new Applying();
  let out: ReturnType<typeof compile>;
  try { out = run(); } catch (e) {
    if (moved()) throw new Applying();
    throw e;
  }
  if (moved()) throw new Applying();
  return out;
};

/** POST /v1/settings/change: the owner's typed change on their settings task, written and filed as one kernel.apply. `asAgent` (POST /v1/settings/agent): an agent's typed change on its own task, filed with the agent as requester and tiered like any instance change:
 * through `self_change`, a self kind about the agent itself; through `change_settings`, the chief of staff's (kernel.fleet-admin) change of any kind the owner's Save takes;
 * through any other tool, a `setting` whose module lets one of the agent's roles write it (settings.<key>.writers). */
export function createSettingsChanges(d: SettingsDeps) {
  const startStamp = d.startStamp;
  const sources = (): Sources => ({ compiled: YAML.parse(readFileSync(join(d.configDir, "paperclip.yaml"), "utf8")) ?? {}, catalog: JSON.parse(readFileSync(join(d.configDir, "modules.json"), "utf8")), switchConn: d.switchConn });
  const count = (changes: unknown) => ((Array.isArray(changes) && changes.length && changes.length <= 10) || refuse("changes: one to ten typed changes"));
  const bundle = (): string[] => JSON.parse(readFileSync(join(d.product, "modules", "marketplace.json"), "utf8")).bundle ?? [];
  const teamOfIn = (compiled: Dict): TeamOf => (key) => {
    const a = has(compiled.agents, key) ? compiled.agents[key] : undefined;
    return a?.team ? { team: a.team.name, record: true } : a?.member_of ? { team: compiled.agents[a.member_of]?.team?.name, record: false } : undefined;
  };
  /** The owner's open settings task and the account behind his sign-in (board session or MCP client), checked here: that account decides the record. A credential that doesn't check out is refused, never quietly put to the reviewer. */
  async function ownerTask(taskId: unknown, credential?: unknown): Promise<{ issue: Dict; account?: string }> {
    if (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/.test(taskId)) refuse("task is the settings task's id");
    const account = credential === undefined ? undefined : (isCredential(credential) && (await d.credentialAccount(credential))) || refuse("that sign-in has ended: sign in again");
    const issue = (await d.task(taskId as string)) ?? refuse("no such task");
    const owner = await d.owner();
    if (!owner || issue.createdByUserId !== owner || issue.createdByAgentId || issue.assigneeAgentId) refuse("a settings change is the owner's own task, made by the board and held by no agent");
    if (!(issue.labels ?? []).some((l: Dict) => l?.name === SETTINGS_LABEL)) refuse(`that task isn't a settings change (no ${SETTINGS_LABEL} label)`);
    if (["done", "cancelled"].includes(String(issue.status))) refuse("that task is closed");
    return { issue, account };
  }
  /** The plan/card a connection_tools change files with (listed-connections.ts): the kernel kind `connection.tools` plans from it. */
  async function apply(taskId: unknown, changes: unknown, credential?: unknown): Promise<{ record: string; tier: number; state: string; sha: string }> {
    count(changes);
    const { issue, account } = await ownerTask(taskId, credential);
    if (d.filed(taskId as string)) refuse("a settings change was already written on that task: file a new one");
    return write(taskId as string, issue, changes as unknown[], sources(), undefined, account ? { account, via: "save" } : undefined);
  }
  async function asAgent(requester: Requester, taskId: string, changes: unknown, module: string, { tool, why }: { tool?: string; why?: unknown } = {}): Promise<{ record: string; tier: number; state: string; sha: string }> {
    count(changes);
    if (why != null && (typeof why !== "string" || why.length > 500 || !plain(why.replace(/\n/g, " ")))) refuse("why: one plain line of at most 500 characters");
    if (tool === "self_change") return self(requester, taskId, changes as unknown[], why as string | undefined);
    const src = sources();
    // The chief of staff's change_settings: any change the owner's Save makes, on its own task, tiered on its merits (the
    // planner sends what the owner holds to his card). A setting a module lets only its writer roles change goes through that
    // module's own tool, which carries the module's own rules (ship_configure refuses a loosening).
    if (tool === "change_settings") {
      if (!requester.roles.includes("kernel.fleet-admin")) refuse("change_settings is the chief of staff's (kernel.fleet-admin): ask Aiden");
      const byModule = new Map<string, Dict>();
      for (const ch of changes as Dict[]) {
        const m = isMap(ch) && ch.kind === "setting" ? src.catalog.find((x) => x.enabled && has(x.settings, ch.key)) : undefined;
        if (!m) continue;
        const writers = [m.settings[ch.key].writers ?? []].flat().filter((r: unknown) => r !== "owner");
        if (writers.length) refuse(`${ch.key} changes through ${m.name}'s own tool, by its ${writers.join(", ")} role`);
        byModule.set(m.name, { ...byModule.get(m.name), [ch.key]: ch.value });
      }
      // The module's own check of the values, as the board's save asks it: its errors are the refusal.
      for (const [module, settings] of byModule) {
        const v = d.validate ? await d.validate(module, settings).catch((e: Error) => refuse(`couldn't check ${module}'s settings: ${e.message}`)) : undefined;
        if (v && !v.ok) refuse(v.errors.map((e) => (e.field ? `${e.field}: ${e.message}` : e.message)).join(" "));
      }
      const issue = (await d.task(taskId)) ?? refuse("no such task");
      return write(taskId, issue, changes as unknown[], src, requester, undefined, why as string | undefined);
    }
    // The filing module speaks only of its own settings, and only for an agent holding a role the setting's `writers` names
    // (an agent of another module may hold it: the Maintainer changing ship's settings).
    const deny = () => refuse(`${module || "this module"} files settings changes only for agents holding a role its setting names a writer, and ${requester.key || requester.name} holds none`);
    for (const ch of changes as Dict[]) {
      if (!isMap(ch) || ch.kind !== "setting") return deny();
      const writers: unknown = src.catalog.find((m) => m.enabled && m.name === module && has(m.settings, ch.key))?.settings?.[ch.key]?.writers;
      if (!Array.isArray(writers) || !writers.some((r) => requester.roles.includes(r))) return deny();
    }
    const issue = (await d.task(taskId)) ?? refuse("no such task");
    return write(taskId, issue, changes as unknown[], src, requester);
  }
  /** An agent's change to itself, validated at the instance main it fetched (`base`), never the live config: compiled in a scratch folder before and after the changes; any refusal comes before a branch is written. The commit is on that same base, so a main that moved since is the code host's "file again". */
  async function self(requester: Requester, taskId: string, changes: unknown[], why?: string) {
    const key = requester.key || refuse("the job's agent has no key");
    for (const ch of changes) if (!isMap(ch) || !SELF_KINDS.includes(String(ch.kind))) refuse(`self_change takes ${SELF_KINDS.join(", ")} changes`);
    const issue = (await d.task(taskId)) ?? refuse("no such task");
    const repo = d.instanceRepo() ?? refuse("this kernel has no instance repo (AIDENHQ_INSTANCE_REPO)");
    const { base } = await d.main([]);
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-self-"));
    try {
      await d.tree(base, dir);
      const compiled = (() => { try { return compileTree(d.product, dir, startStamp, undefined, d.applying); } catch (e) { if (e instanceof Applying) throw e; return refuse(`the instance doesn't compile at ${base.slice(0, 12)}: ${(e as Error).message}`); } })();
      const skillModule = moduleSkillOwner([join(d.product, "modules"), join(dir, "modules")]);
      const read = (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : undefined);
      const src: Sources = { compiled: compiled.paperclip, catalog: compiled.catalog, self: { key, roles: requester.roles }, skillModule, current: read };
      const typed = (changes as Change[]).map((ch) => (ch.kind === "routine_def" ? { ...ch, agent: key } : ch));
      const localOf = localOfIn(src.compiled);
      const routineOf = routineOfIn(src.catalog);
      const allowed = allowedPaths(typed, localOf, routineOf);
      for (const ch of changes) checkTyped(ch, src);
      const files = planFiles(typed, { read, localOf, routineOf, teamOf: teamOfIn(src.compiled), moduleHandbook: () => undefined, bundle: bundle() });
      const stray = [...files.keys()].filter((f) => !allowed.includes(f));
      if (stray.length) refuse(`it would change ${stray.join(", ")}, which these changes may not touch`);
      if (!files.size) refuse("it changes nothing: the instance is already like this");
      for (const [p, t] of files) {
        if (t === null) rmSync(join(dir, p), { force: true });
        else (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), t));
      }
      try { compileTree(d.product, dir, startStamp, undefined, d.applying); } catch (e) { if (e instanceof Applying) throw e; refuse(`it doesn't compile: ${(e as Error).message}`); }
      return commit(repo, base, taskId, issue, typed, files, requester, undefined, why);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  /** A batch that is a listed connection's tool switch (connection_tools): one per batch, filed as the kernel's row write, never an apply. */
  const switchOf = (changes: unknown[]): Dict | undefined => (changes.find((ch) => isMap(ch) && ch.kind === "connection_tools") as Dict | undefined);
  async function write(taskId: string, issue: Dict, changes: unknown[], src: Sources, requester?: Requester, owner?: { account: string; via: string }, why?: string) {
    const switched = switchOf(changes);
    if (switched) {
      // A tools switch is its own record, on the kernel's listed-connection row: it writes no instance file, so it is never
      // mixed into an apply (the two would have different subjects, and a row write has no commit to land). The owner's save
      // path does not take it: a listed connection's tools are switched by the owner's Connections dialog.
      if (owner) refuse("connection_tools is an agent's change: the owner switches a connection's tools in Connections");
      if (changes.length !== 1) refuse("connection_tools is one change on its own, never with others");
      const fileTools = d.fileTools ?? refuse("connection_tools is unavailable: this kernel can't file a connection tool switch");
      count(changes);
      if (!src.switchConn) refuse("connection_tools is unavailable: no connection list on this kernel");
      // The same strict field check every kind gets: `add` (a tool's class) is the kernel's to compute, and a stray field is refused.
      checkTyped(switched, src);
      // The raw typed change: the kind's planner prepares it (listed-connections.ts prepareSwitch) and the record's args carry
      // the prepared switch. Preparing here too would reject `all_read`'s expanded `tools_on`.
      const r = await fileTools(switched, taskId, requester ?? APPS_MOVE);
      d.log?.("connection tools switched", { task: issue.identifier ?? taskId, connection: switched.name, record: r.id, tier: r.tier, ...(requester ? { agent: requester.key } : {}) });
      return { record: r.id, tier: r.tier, state: r.state, sha: "" };
    }
    const repo = d.instanceRepo() ?? refuse("this kernel has no instance repo (AIDENHQ_INSTANCE_REPO)");
    const typed = changes as Change[];
    const localOf = localOfIn(src.compiled);
    const routineOf = routineOfIn(src.catalog);
    const allowed = allowedPaths(typed, localOf, routineOf);
    const { base, texts } = await d.main(allowed);
    // A module change is judged against instance.yaml at main, not only the compiled catalog (which the last apply can lag): the
    // same source the Library's install reads, so the two routes can't answer differently for one state. The texts main was read
    // for are the ones the plan writes on, so this is one main, never two that could move between them.
    const moduleChange = typed.some((c) => c.kind === "module");
    // What the batch writes beyond a listing already in instance.yaml: any non-module change, a module turned off that the file lists,
    // or a module turned on that the file doesn't list. A stranded module beside any of these is repaired by the same commit.
    const inYaml = (c: Change) => listsModule(texts.get("instance.yaml"), String(c.name).split("@")[0]!, String(c.name).includes("@") ? String(c.name).split("@")[1] : undefined);
    const writes = typed.some((x) => x.kind !== "module" || (x.on === false ? inYaml(x) : !inYaml(x)));
    for (const ch of changes) checkTyped(ch, { ...src, current: (p) => texts.get(p), ...(moduleChange ? { listed: (bare: string, mkt?: string) => listsModule(texts.get("instance.yaml"), bare, mkt), writes } : {}) });
    // One module per name across the batch: two listings of one bare name would both pass the check above, and only the first is written.
    const turnedOn = (changes as Dict[]).filter((c) => c.kind === "module" && c.on === true).map((c) => String(c.name).split("@")[0]!);
    if (new Set(turnedOn).size < turnedOn.length) refuse("a change turns on two modules with the same name: one module per name");
    // Turning off the active model provider's module would leave every model call without an adapter; re-read at the apply (providerRemovalRefusal), since the owner may switch before it lands.
    const active = d.provider?.();
    const activeModule = d.providerModule?.(active ?? "");
    if (activeModule && (changes as Dict[]).some((c) => c.kind === "module" && c.on === false && String(c.name).split("@")[0] === activeModule))
      refuse(`${activeModule} provides the active model provider (${active}): switch providers first (Settings, Model), then turn it off`);
    const moduleHandbook = (key: string) => {
      const a = has(src.compiled.agents, key) ? src.compiled.agents[key] : undefined;
      try { return readFileSync(a?.handbook_fork ? join(d.product, "modules", a.module, "agents", key, "AGENTS.md") : String(a?.instructions), "utf8"); } catch { return undefined; }
    };
    const files = planFiles(typed, { read: (p) => texts.get(p), localOf, routineOf, teamOf: teamOfIn(src.compiled), moduleHandbook, bundle: bundle() });
    const stray = [...files.keys()].filter((f) => !allowed.includes(f));
    if (stray.length) refuse(`it would change ${stray.join(", ")}, which these changes may not touch`);
    if (!files.size) refuse("it changes nothing: the instance is already like this");
    return commit(repo, base, taskId, issue, typed, files, requester, owner, why);
  }
  /** One commit per task+content at a time, so an overlapping retry of the same change finds the first call's card, not a second one. */
  const committing = new Map<string, Promise<unknown>>();
  function commit(repo: string, base: string, taskId: string, issue: Dict, typed: Change[], files: Map<string, string | null>, requester?: Requester, owner?: { account: string; via: string }, why?: string) {
    if (!requester || !d.open) return commitOne(repo, base, taskId, issue, typed, files, requester, owner, why);
    // ignore: the earlier turn's own caller got its error; this one only waits for its turn
    const turn = (committing.get(`${taskId}:${changeContent(files)}`) ?? Promise.resolve()).catch(() => undefined).then(() => commitOne(repo, base, taskId, issue, typed, files, requester, owner, why));
    committing.set(`${taskId}:${changeContent(files)}`, turn);
    return turn.finally(() => { if (committing.get(`${taskId}:${changeContent(files)}`) === turn) committing.delete(`${taskId}:${changeContent(files)}`); });
  }
  async function commitOne(repo: string, base: string, taskId: string, issue: Dict, typed: Change[], files: Map<string, string | null>, requester?: Requester, owner?: { account: string; via: string }, why?: string) {
    // The branch is written by the code host before the planner sees it: a compiler that no longer matches the checkout is refused
    // here too, so a mid-apply write leaves no half-filed branch behind (the planner's own guard is the one that catches the rest
    // of the window: ops/apply-config-work.sh detaches after this read, before the file lands).
    if (d.applying?.() === true || (startStamp !== undefined && compilerStamp(d.product) !== startStamp)) throw new Applying();
    // One open card per unchanged change: the same content key already waiting (review, owner, approved or claimed) is that
    // card, returned before a branch is written. A card whose own land failed is not open, so a refile after a real failure works.
    // A card written on an older main can no longer land (the code host refuses a moved base): it is closed as superseded and the
    // unchanged change is filed on the main this call read, so the caller gets a commit the owner can actually approve.
    if (requester && d.open) {
      const prior = d.open(taskId, changeContent(files));
      if (prior && (!prior.base || prior.base === base)) return { record: prior.record, tier: prior.tier, state: prior.state, sha: prior.sha };
      if (prior) d.supersede?.(prior.record, "superseded: the instance's main moved on, so this card could no longer land; the same change is filed on the new main");
    }
    const ident = String(issue.identifier ?? taskId).toLowerCase();
    // An agent may change settings more than once on its task: each change its own branch. The branch is named for the change's own
    // content (and the main it is written on), so a retry after a refusal that landed no card reuses it rather than leaving an
    // orphan; a different change on the same task gets a different branch.
    const branch = requester ? `settings/${ident}-${changeContent(files).slice(0, 12)}-${base.slice(0, 12)}` : `settings/${ident}`;
    const by = requester ? `${requester.key || requester.name}'s` : "the owner's";
    const { sha } = await d.write({ repo, base, branch, files: Object.fromEntries(files), message: `settings: ${typed.map((c) => c.kind).join(", ")} (${issue.identifier ?? taskId})\n\n${why ? `${why}\n\n` : ""}Written by the kernel from ${by} typed change on ${issue.identifier ?? taskId}; no agent wrote it.` });
    const r = await d.file({ repo, branch, sha }, taskId, requester, owner);
    d.log?.("settings change filed", { task: issue.identifier, kinds: typed.map((c) => c.kind), record: r.id, tier: r.tier, ...(requester ? { agent: requester.key } : {}) });
    return { record: r.id, tier: r.tier, state: r.state, sha };
  }
  /**
   * The owner's own Claude proposes a local module (propose_module): a bounded set of text files under `modules/<name>/`, checked
   * (module-proposal.ts), written on the instance's main at the base it names and compiled before and after, then filed as one
   * kernel.apply the AI reviewer decides, like any local module. The sign-in is checked (a fresh authorization) but never decides
   * the card. The same content again is the same card; different content closes the module's open card and files a new one.
   * The plan is written into the module as PLAN.md, so the card, the reviewer and the owning agent all read it.
   */
  /** One proposal per module at a time: the lookup of its open cards, the filing and the closing of the old ones are one step. */
  const proposing = new Map<string, Promise<unknown>>();
  async function proposeModule(taskId: unknown, body: unknown, credential?: unknown) {
    const name = String((body as { name?: unknown } | null)?.name ?? "");
    // ignore: the earlier proposal's own caller got its error; this one only waits for its turn
    const turn = (proposing.get(name) ?? Promise.resolve()).catch(() => undefined).then(() => proposeOne(taskId, body, credential));
    proposing.set(name, turn);
    try { return await turn; } finally { if (proposing.get(name) === turn) proposing.delete(name); }
  }
  async function proposeOne(taskId: unknown, body: unknown, credential?: unknown) {
    if (credential === undefined) refuse("sign in again: a module is proposed only in the owner's own sign-in");
    const { issue } = await ownerTask(taskId, credential);
    const lists = d.proposals ?? refuse("modules can't be proposed on this kernel");
    let p;
    try { p = checkProposal(body); } catch (e) { if (e instanceof ProposalRefused) refuse(e.message); throw e; }
    if ("PLAN.md" in p.files) refuse("PLAN.md: written by the kernel from `plan`; leave it out");
    const repo = d.instanceRepo() ?? refuse("this kernel has no instance repo (AIDENHQ_INSTANCE_REPO)");
    const hash = proposalHash(p);
    const branch = branchOf(p.name, hash);
    const earlier = lists.list().filter((r) => branchNameOf(r.branch) === p.name);
    const again = earlier.find((r) => r.branch === branch && ["review", "owner", "approved", "claimed", "done"].includes(r.state));
    if (again) return { record: again.id, tier: again.tier, state: again.state, sha: again.sha, existing: true };
    const { base } = await d.main([]);
    if (base !== p.base) refuse(`the instance's main is ${base}, not ${p.base}: read build_guide again and propose on that commit`);
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-module-"));
    try {
      await d.tree(base, dir);
      const root = join(dir, "modules", p.name);
      const had = filesUnder(root);
      const compiledAt = (what: string) => { try { return compileTree(d.product, dir, startStamp, undefined, d.applying); } catch (e) { if (e instanceof Applying) throw e; return refuse(`${what}: ${(e as Error).message}`); } };
      const before = compiledAt(`the instance doesn't compile at ${base.slice(0, 12)}`);
      const row = before.catalog.find((m: Dict) => m.name === p.name);
      if (row && row.tier !== "local") refuse(`${p.name} is already ${row.tier === "official" ? "an official" : "a marketplace"} module: pick another name`);
      let named: unknown;
      try { named = YAML.parse(p.files["module.yaml"]!)?.name; } catch (e) { refuse(`module.yaml doesn't parse: ${(e as Error).message.split("\n")[0]}`); }
      if (named !== p.name) refuse(`module.yaml's name is ${JSON.stringify(named)}, not ${p.name}`);
      const files = new Map<string, string | null>(had.map((f) => [`modules/${p.name}/${f}`, null]));
      for (const [rel, text] of Object.entries({ ...p.files, "PLAN.md": `${p.plan.trim()}\n` })) files.set(`modules/${p.name}/${rel}`, text);
      for (const [f, t] of files) {
        if (t === null) rmSync(join(dir, f), { force: true });
        else (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), t));
      }
      const wrong = wrongRefs(runtimeRefs(before), runtimeRefs(compiledAt("it doesn't compile")), d.listed?.() ?? {});
      if (wrong) refuse(wrong);
      // The app's code goes to its own repo (the module's `own_repo`) as a reviewed pull request; filed first, so a refusal files no card.
      let app: { record: string; tier: number; state: string } | undefined;
      if (p.appFiles) {
        const repo = ((YAML.parse(p.files["module.yaml"]!)?.apps ?? []) as Dict[]).map((a) => a?.own_repo).find((r) => typeof r === "string");
        if (!repo) refuse("app/: the module's apps entry names the repository its code goes to (own_repo: <org>/<name>)");
        const publish = d.publishApp ?? refuse("app code can't be proposed on this kernel (no GitHub code host)");
        const appRepo = d.appRepo ?? refuse("app code can't be proposed on this kernel (no GitHub code host)");
        // The tree as a change set against what the proposer downloaded: the repo's head, or a new app's starter its repo is seeded with.
        const set = await appRepo.changes(String(repo), p.appBase!, p.appFiles).catch((e: Error) => refuse(`app/: ${e.message}`));
        const args = { repo: String(repo), branch: `build/${hash.slice(0, 12)}`, title: `feat: ${p.name} app`, body: `The app's code, proposed by the owner's own Claude (propose_module) with the module ${p.name}.\n\n${p.plan.slice(0, 6000)}`, files: set.files.map(([path, text]) => ({ path, text })), ...(set.delete.length ? { delete: set.delete } : {}), ...(set.seed ? { seed: set.seed } : { base: p.appBase }) };
        // The code host takes one write's args in a 1 MB request (the SDK's executor): a bigger change is refused here, by name.
        if (Buffer.byteLength(JSON.stringify(args)) > APP_CHANGE_MAX) refuse(`app/: the change to ${repo} is over ${APP_CHANGE_MAX / 1000} KB; propose it in smaller steps (change fewer files at a time)`);
        // A new app is created and seeded even with nothing of its own yet; an existing one with no change files nothing.
        const r = set.seed || set.files.length || set.delete.length ? await publish(args, taskId as string).catch((e: Error) => refuse(`the app's code: ${e.message}`)) : undefined;
        if (r) app = { record: r.id, tier: r.tier, state: r.state };
      }
      const ident = String(issue.identifier ?? taskId).toLowerCase();
      const { sha } = await d.write({ repo, base, branch, files: Object.fromEntries(files), message: `module: ${p.name} (${issue.identifier ?? taskId})\n\nProposed by the owner's own Claude (propose_module) on ${issue.identifier ?? taskId}; written by the kernel from the files it sent, which compile. The plan is modules/${p.name}/PLAN.md.` });
      const r = await d.file({ repo, branch, sha }, taskId as string);
      // The old card closes only once the new one stands, so a refused re-proposal leaves the old one to decide.
      for (const o of earlier) if (["review", "owner", "approved"].includes(o.state) && lists.close(o.id, `superseded: ${p.name} was proposed again as ${r.id} (${ident})`)) d.log?.("module proposal superseded", { module: p.name, record: o.id, by: r.id });
      d.log?.("module proposed", { task: issue.identifier, module: p.name, record: r.id, tier: r.tier });
      return { record: r.id, tier: r.tier, state: r.state, sha, ...(app ? { app } : {}) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  /** The Library's install plan of a catalog entry: the instance at main with the install written in, compiled as this host compiles it, and what it hands out, bound by a digest. `settings`: values for its settings with no default.
   * A marketplace module whose services build from its source: the plan names the exact source each builds from (its build folder's content hash at that commit), so a new builder or host rebuilds it with no save. */
  async function libraryPlan(entry: unknown, settings: unknown = {}) {
    if (!NAME_Q.test(String(entry))) refuse("entry is name or name@marketplace");
    const [name, mkt = "aidenhq"] = String(entry).split("@") as [string, string?];
    const src = sources();
    const row = src.catalog.find((m) => m.name === name && String(m.marketplace ?? "aidenhq") === mkt) ?? refuse(`there is no ${entry} in the catalog`);
    const official = mkt === "aidenhq";
    const resave = Boolean(row.enabled && !official && Array.isArray(row.builds) && row.builds.length);
    if (row.enabled && !resave) refuse(`${entry} is already installed`);
    const listed = official || resave ? undefined : isMap(row.at) && SHA.test(String(row.at.sha)) ? String(row.at.sha) : refuse(`${entry} has no commit to install`);
    const values: Dict = isMap(settings) && Object.keys(settings).length <= 20 ? settings : refuse("settings is a map of the entry's own settings");
    if (resave && Object.keys(values).length) refuse(`${entry} is installed: its settings are on its own page`);
    for (const [k, v] of Object.entries(values)) {
      // A credential is a sign-in's secret, never a setting written to instance.yaml.
      if (!has(row.settings, k) || /token|secret|password/i.test(k)) refuse(`${entry} has no setting ${k}`);
      // Settings are one namespace (instance.yaml settings:): a key the kernel or another module declares is never the entry's to set.
      const owner = src.catalog.find((m) => m !== row && has(m.settings, k));
      if (owner) refuse(`${entry} can't set ${k}: it is ${owner.name}'s setting`);
      checkSettingValue(k, v, row.settings[k]);
    }
    const needed = resave ? [] : Object.entries<Dict>(row.settings ?? {}).filter(([k, x]) => !has(x, "default") && !/token|secret|password/i.test(k) && !src.catalog.some((m) => m !== row && has(m.settings, k))).map(([key, x]) => ({ key, title: String(x.title ?? key), help: String(x.doc ?? ""), required: x.required === true, type: x.type === "array" ? ("list" as const) : hasBounds(numberBounds(x)) ? ("number" as const) : ("text" as const) }));
    // A third-party install saves the tuple it installs (source and sha), so a later index change never moves or breaks it.
    const changes: Change[] = resave ? [] : [{ kind: "module", name: String(entry), on: true, ...(listed && isMap(row.at) ? { sha: listed, source: { url: String(row.at.url), path: String(row.at.path ?? "") } } : {}) }];
    const { base } = await d.main([]);
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-library-"));
    try {
      await d.tree(base, dir);
      const read = (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : undefined);
      const instance: Dict = YAML.parse(read("instance.yaml") ?? "{}") ?? {};
      const set = instance.settings ?? {};
      const blank = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
      const settingsNeeded = needed.filter((x) => blank(set[x.key]));
      // What to ask comes first: a stranded module whose last apply failed on a missing required setting must still hand the dialog
      // its fields, or the repair values can never be supplied.
      if (settingsNeeded.some((x) => x.required && blank(values[x.key]))) return { entry: String(entry), settingsNeeded, needsSettings: true as const };
      // The install is judged against instance.yaml at main, the same source change_settings reads, not only the compiled catalog:
      // a half-landed install leaves the module listed there while the catalog (the last apply) still shows it off.
      if (!resave) checkTyped(changes[0], { ...src, listed: (bare, mkt) => listsModule(read("instance.yaml"), bare, mkt), writes: Object.keys(values).length > 0 });
      const libraryFile = join(d.product, "modules", "library.json");
      const remote = (inst: Dict) => remoteModules(withLibrary(inst, existsSync(libraryFile) ? readFileSync(libraryFile, "utf8") : undefined), { ...hostFetch(d.product), parse: (t: string) => YAML.parse(t) });
      const remoteOf = (inst: Dict) => remote(inst).find((r) => r.name === name && r.marketplace === mkt);
      const listOf = (inst: Dict) => (Array.isArray(inst.modules) ? (inst.modules as unknown[]) : []);
      const nameOf = (m: unknown) => String(isMap(m) ? m.id : m).split("@")[0];
      const current = resave ? remoteOf(instance) ?? refuse(`${entry} can't be read`) : undefined;
      const target = official ? undefined : remoteOf({ ...instance, modules: [...listOf(instance).filter((m) => nameOf(m) !== name), resave ? String(entry) : { id: String(entry), sha: listed, source: changes[0]!.source }] }) ?? refuse(resave ? `${entry} isn't listed by ${mkt} any more: it keeps running what you saved` : `${entry} can't be read`);
      const inputs: Record<string, string> = Object.fromEntries(Object.entries<Dict>((target?.def as Dict | undefined)?.services?.run ?? {}).filter(([, x]) => typeof x?.build === "string" && !String(x.build).includes("$")).map(([svc, x]) => [svc, remoteBuild(name, svc, x.build, target!.root, target!.at, BUILDER_IMAGE).hash]));
      const pinned = listOf(instance).find((m) => nameOf(m) === name) as Dict | undefined;
      if (resave && isMap(pinned) && pinned.sha === target!.at.sha && JSON.stringify(pinned.inputs ?? {}) === JSON.stringify(inputs)) refuse(`${entry} already runs the source its marketplace lists`);
      const own: Change[] = resave ? [{ kind: "inputs", name: String(entry), sha: target!.at.sha, source: { url: target!.at.url, path: target!.at.path }, inputs }] : [Object.keys(inputs).length ? { ...changes[0]!, inputs } : changes[0]!];
      const typed: Change[] = [...own, ...Object.entries(values).map(([key, value]) => ({ kind: "setting", key, value }))];
      const files = planFiles(typed, { read, localOf: () => undefined, teamOf: () => undefined, moduleHandbook: () => undefined, bundle: bundle() });
      // Nothing to write: instance.yaml at main already holds exactly this install, so the code host would refuse an empty commit
      // (its `files:` error). Name the state instead of planning a change that can't land.
      if (!files.size && !resave) refuse(`${name} is already listed in instance.yaml modules:, but the last apply did not bring it up (the module list shows it off). Re-apply once main moves (a fix or a revert); if the apply that failed is held, run ops/apply-config.sh --force from the host shell. A plain install can't start it, because the config already says on.`);
      for (const [p, t] of files) if (t !== null) writeFileSync(join(dir, p), t);
      const head = (() => { try { return compileTree(d.product, dir, startStamp, undefined, d.applying); } catch (e) { if (e instanceof Applying) throw e; return refuse(`${entry} doesn't install here: ${(e as Error).message}`); } })();
      const headRow = head.catalog.find((m: Dict) => m.name === name && m.enabled) ?? refuse(`${entry} isn't on after the install`);
      // The tuple is what compiled (its source and commit), so a listing that moved between the dialog and the save moves the digest.
      const tuple: Tuple = official ? { url: "aidenhq", path: `modules/${name}`, sha: String(headRow.revision ?? "") } : isMap(headRow.at) ? { url: String(headRow.at.url), path: String(headRow.at.path ?? ""), sha: String(headRow.at.sha) } : refuse(`${entry} has no source after the install`);
      if (listed && tuple.sha !== listed) refuse(`${entry} compiled at ${tuple.sha.slice(0, 12)}, not the listed ${listed.slice(0, 12)}`);
      const origin = (sha: string) => `${mkt} at ${sha.slice(0, 12)} (tier ${headRow.tier})`;
      const inputLines = Object.entries(inputs).map(([svc, hash]) => ({ text: inputLine(svc, hash, tuple.sha), class: "serious" as const }));
      const defOf = (m: Dict): Dict => (m.tier === "official" ? (YAML.parse(readFileSync(join(d.product, "modules", m.name, "module.yaml"), "utf8")) ?? {}) : m.marketplace !== "aidenhq" ? remote(YAML.parse(read("instance.yaml") ?? "{}") ?? {}).find((r) => r.name === m.name && r.marketplace === m.marketplace)?.def ?? refuse(`${m.name}@${m.marketplace} can't be read`) : refuse(`${m.name} runs a fork: turn it on on its own first`));
      const was = new Set(src.catalog.filter((m) => m.enabled).map((m) => m.name));
      const deps = head.catalog.filter((m: Dict) => m.enabled && m.name !== name && m.name !== "kernel" && !was.has(m.name)).map((m: Dict) => ({ name: String(m.name), def: defOf(m), row: m }));
      let authority: LibraryAuthority;
      if (resave) {
        const diff = authorityDiff(name, current!.def, target!.def, current!.at.sha !== target!.at.sha, [], { base: origin(current!.at.sha), head: origin(tuple.sha) }).changes.filter((c) => c.what !== "code changes");
        const depLines = deps.flatMap((x) => [{ text: `Also turns on ${x.name}`, class: "serious" as const }, ...authorityDiff(x.name, undefined, x.def, true).changes.filter((c) => c.what !== "code changes").map((c) => ({ text: `${x.name}: ${c.what}`, class: c.owner ? ("serious" as const) : ("plain" as const) }))]);
        authority = { lines: [...inputLines, ...depLines, ...diff.map((c) => ({ text: c.what, class: c.owner ? ("serious" as const) : ("plain" as const) }))], agents: [], services: Object.keys(inputs), secrets: [], writes: [], routines: [] };
      } else {
        authority = libraryAuthority(name, defOf(headRow), official ? undefined : origin(tuple.sha), headRow, head.paperclip, deps);
        authority.lines.unshift(...inputLines);
      }
      return { entry: String(entry), tuple, digest: planDigest(String(entry), tuple, authority), authority, settingsNeeded, base, typed, files };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  /** The owner's install from the Library: planned again at main, refused (409) unless it is exactly what his dialog showed (digest), then written on that same base and filed as his own save. */
  async function install(taskId: unknown, b: Dict, credential?: unknown) {
    const { issue, account } = await ownerTask(taskId, credential);
    if (d.filed(taskId as string)) refuse("a settings change was already written on that task: file a new one");
    if (typeof b?.digest !== "string" || !/^[0-9a-f]{64}$/.test(b.digest)) refuse("digest is the plan's");
    const planned = await libraryPlan(b.entry, b.settings ?? {});
    if ("needsSettings" in planned) return refuse(`${planned.entry} needs its settings: ${planned.settingsNeeded.map((x) => x.title).join(", ")}`);
    const p = planned as Exclude<typeof planned, { needsSettings: true }>;
    if (p.digest !== b.digest) throw new Moved(`what ${p.entry} would install changed since you looked: review it again`);
    const repo = d.instanceRepo() ?? refuse("this kernel has no instance repo (AIDENHQ_INSTANCE_REPO)");
    return commit(repo, p.base, taskId as string, issue, p.typed, p.files, undefined, account ? { account, via: "save" } : undefined);
  }
  /**
   * A leftover apps.yaml moved into modules, and local modules' `feedback_to` converted (scripts/compiler/apps-move.ts): written
   * by the code host on a branch named for the change and main's head, filed as a kernel.apply on the kernel task `task` gives it
   * (one per change), tiered like any instance change. Nothing while there is nothing to move, while an apply on that task is
   * open, landed or rejected, or when one already failed on this same main (one that failed because main moved is filed again).
   */
  async function moveApps({ task, filed }: { task: (t: { title: string; description: string; source: string; role: string; quiet: true }) => Promise<{ id: string }>; filed: (task: string) => { state: string; branch: string }[] }) {
    const repo = d.instanceRepo();
    if (!repo) return undefined;
    // It writes an apply on the checkout's own manifests: mid-pin-change that is the mixed pair (compileTree), so it waits for the next tick.
    if (d.applying?.() === true || (startStamp !== undefined && compilerStamp(d.product) !== startStamp)) throw new Applying();
    const names = appsOf((await d.main([APPS_FILE])).texts.get(APPS_FILE)).map((e) => String(e.name));
    const localPaths = sources().catalog.filter((m) => m.tier === "local").map((m) => `modules/${m.name}/module.yaml`);
    const { base, texts } = await d.main([...new Set([APPS_FILE, "instance.yaml", ...localPaths, ...names.flatMap((n) => [`modules/${n}/module.yaml`, `modules/${n}-app/module.yaml`])])]);
    const apps = texts.get(APPS_FILE);
    // Local modules as main has them (the manifests just read), every other module from the catalog: what compile sees on that main.
    const locals = [...texts].flatMap(([p, t]) => { const n = /^modules\/([^/]+)\/module\.yaml$/.exec(p)?.[1]; return n ? [{ name: n, tier: "local", kind: (YAML.parse(t) ?? {}).kind }] : []; });
    const modules = [...sources().catalog.filter((m) => m.tier !== "local").map((m) => ({ name: String(m.name), tier: m.tier, kind: m.kind })), ...locals];
    const moved = apps === undefined ? new Map<string, string | null>() : moveFiles({ apps, instance: texts.get("instance.yaml") ?? "", module: (n) => texts.get(`modules/${n}/module.yaml`), modules });
    // Every local module as the move leaves it, its `feedback_to` converted.
    const after = new Map([...new Set([...texts.keys(), ...moved.keys()])].flatMap((p): [string, string][] => { const t = moved.has(p) ? moved.get(p) : texts.get(p); return /^modules\/[^/]+\/module\.yaml$/.test(p) && typeof t === "string" ? [[p, t]] : []; }));
    for (const [p, t] of convertFeedback(after)) moved.set(p, t);
    if (!moved.size) return undefined;
    const key = blobSha([...moved].map(([p, t]) => `${p}\n${t ?? ""}`).join("\n")).slice(0, 12);
    const t = await task({ title: "Upgrade the instance's apps", source: `kernel:apps-move:${key}`, role: "kernel.platform-engineer", quiet: true, description: "Moves each app in a leftover apps.yaml into a local module (modules/<name>/module.yaml), with its share and panel in instance.yaml `apps.<name>`, and converts an app's `feedback_to` into the routine on its `app.feedback` event that wakes the agent it named: the upgrade to apps in modules, written by the kernel. No agent works on this task; it closes once the apply lands." });
    const branch = `settings/apps-move-${key}-${base.slice(0, 12)}`;
    if (filed(t.id).some((r) => !["failed", "stale", "cancelled", "unknown"].includes(r.state) || r.branch === branch)) return undefined;
    // instance.yaml's untouched lines keep their own spacing (its writer for every settings change), so the card's diff is the move.
    const files = new Map([...moved].map(([p, t]) => [p, p === "instance.yaml" && t !== null && texts.has(p) ? yamlText(YAML.parseDocument(t), texts.get(p)!) : t]));
    const { sha } = await d.write({ repo, base, branch, files: Object.fromEntries(files), message: `apps: ${apps === undefined ? "convert feedback_to into app.feedback routines" : "move apps.yaml into modules"}\n\nWritten by the kernel (the upgrade to apps in modules); no agent wrote it.` });
    const r = await d.file({ repo, branch, sha }, t.id, APPS_MOVE);
    d.log?.("apps upgrade filed", { record: r.id, tier: r.tier, apps: names.length, files: moved.size });
    return r;
  }
  // The plan a connection_tools change files with: the raw typed change prepared against the row, carded and tiered by its class
  // (listed-connections.ts). The kernel kind `connection.tools` plans from it, so the record's args are the prepared switch.
  const switchPlan = (args: unknown) => {
    const c = d.switchConn ?? refuse("connection_tools is unavailable: no connection list on this kernel");
    const prepared = c.check(args);
    const t = c.tier(prepared);
    return { args: prepared, card: c.card(prepared), ...(t.tier > 0 ? { raise: { tier: t.tier as 1 | 2, rule: t.rule, reason: t.reason } } : {}) };
  };
  return Object.assign(apply, { asAgent, ownerTask, moveApps, proposeModule, switchPlan, head: async () => (await d.main([])).base,
    appStart: async (repo: unknown) => {
      if (repo !== undefined && (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo))) refuse("repo is owner/name");
      return (d.appRepo ?? refuse("no GitHub code host here")).start(repo as string | undefined);
    }, libraryPlan: async (entry: unknown, settings?: unknown) => { const p = await libraryPlan(entry, settings); if ("needsSettings" in p) return p; const { base: _b, typed: _t, files: _f, ...plan } = p; return plan; }, install });
}

function moduleSkillOwner(roots: string[]): (name: string) => string | undefined {
  return (name) => roots.flatMap((root) => (existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "library" && existsSync(join(root, e.name, "skills", name, "SKILL.md"))).map((e) => e.name) : [])).sort()[0];
}

/** A local module's files that steer its agents (its manifest, handbooks, and skills' SKILL.md and references/*.md): any other file of it is code, a script in a skill folder too. */
const STEERING = /^modules\/[^/]+\/(module\.yaml|agents\/[^/]+\/AGENTS\.md|skills\/[^/]+\/(SKILL\.md|references\/[^/]+\.md))$/;

/** Both sides of an apply as the planner reads them: compiled skill and tool lists and skill files at the base and with the commit on top, and the authority diff of each touched local module. `fetch` brings the instance checkout up to main first (the base is on it). */
/** The `name?` grants and app calls a compile left for the kernel to resolve against the owner's board connections, one line each: `who name [tools]`. */
function runtimeRefs(out: Dict): Map<string, { name: string; tools: string[] }> {
  const refs = new Map<string, { name: string; tools: string[] }>();
  for (const [k, a] of Object.entries<Dict>(out.paperclip.agents ?? {})) for (const [name, g] of Object.entries<unknown>(a.listed ?? {})) refs.set(`${k} ${name} ${JSON.stringify(g)}`, { name, tools: Array.isArray(g) ? (g as string[]) : [] });
  for (const [app, a] of Object.entries<Dict>(out.paperclip.apps ?? {})) for (const [name, t] of Object.entries<string[]>(a.calls ?? {})) if (!out.paperclip.mcp_servers?.[name]) refs.set(`app:${app} ${name} ${JSON.stringify(t)}`, { name, tools: t });
  return refs;
}

/**
 * Why a compile newly names a board connection that isn't there, or a tool it doesn't have (none: undefined): such a change is
 * refused, since a typo would otherwise grant nothing, silently, for good. `conns`: the owner's board connections and their tools.
 */
function wrongRefs(before: Map<string, { name: string; tools: string[] }>, after: Map<string, { name: string; tools: string[] }>, conns: Record<string, string[]>): string | undefined {
  const wrong = [...after].filter(([k]) => !before.has(k)).flatMap(([, r]) => (!Object.hasOwn(conns, r.name) ? [`${r.name}? names no connection: add it on the board (Settings, Connections, Add connection) first, or fix the name`] : r.tools.filter((t) => !conns[r.name]!.includes(t)).map((t) => `${r.name} has no tool ${t} (its tools: ${conns[r.name]!.slice(0, 8).join(", ")})`)));
  return wrong.length ? [...new Set(wrong)].join("; ") : undefined;
}

/** `listed`: the owner's board connections and their tools now (listed-connections.ts), for wrongRefs. `startStamp`: the compiler closure's stamp this kernel loaded, as compileTree's. */
export function applySides({ product, fetch, tree, listed = () => ({}), startStamp, applying }: { product: string; fetch: () => Promise<unknown>; tree: (base: string, to: string) => Promise<void>; listed?: () => Record<string, string[]>; startStamp?: string; applying?: () => boolean }) {
  return async (c: { base?: string; files: string[]; texts: { head: Record<string, string> } }) => {
    if (!c.base) throw new Error("the commit's base isn't known");
    await fetch();
    const dir = mkdtempSync(join(tmpdir(), "aidenhq-skills-"));
    try {
      await tree(c.base, dir);
      const touched = [...new Set(c.files.map((f) => /^modules\/([a-z0-9][a-z0-9-]*)\//.exec(f)?.[1]).filter((m): m is string => !!m))];
      const manifest = (m: string) => { const f = join(dir, "modules", m, "module.yaml"); return existsSync(f) ? (YAML.parse(readFileSync(f, "utf8")) ?? {}) : undefined; };
      // A base manifest that doesn't parse counts as none: an apply may repair it (the head must parse and compile).
      const baseDefs = Object.fromEntries(touched.map((m) => [m, (() => { try { return manifest(m); } catch { return undefined; } })()]));
      // Each side's agents' skill lists and granted tools (`<connection>.<tool>`), the write checks and reviewer that run, and its registry's apps (the owner's sharing merged in).
      const side = () => {
        const out = compileTree(product, dir, startStamp, undefined, applying);
        const agents = Object.entries<Dict>(out.paperclip.agents);
        const reviewer = (out.kernelModules as Dict).reviewer?.module;
        return { lists: Object.fromEntries(agents.map(([k, a]) => [k, (a.skills ?? []) as string[]])), tools: Object.fromEntries(agents.map(([k, a]) => [k, Object.entries<string[]>(a.enabled_tools ?? {}).flatMap(([c, ts]) => ts.map((t) => `${c}.${t}`))])), enforcement: [...Object.keys(out.checks ?? {}).map((id) => `check ${id}`), ...(reviewer ? [`the AI reviewer (${reviewer})`] : [])], apps: (out.apps.apps ?? []) as Dict[], refs: runtimeRefs(out) };
      };
      const was = (() => { try { return side(); } catch (e) { if (e instanceof Applying) throw e; return { lists: {} as Record<string, string[]>, tools: {} as Record<string, string[]>, enforcement: [] as string[], apps: [] as Dict[], refs: new Map<string, { name: string; tools: string[] }>() }; } })();
      const before = was.lists;
      for (const f of c.files) {
        const t = Object.hasOwn(c.texts.head, f) ? c.texts.head[f] : undefined;
        if (t === undefined) rmSync(join(dir, f), { force: true });
        else (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), t));
      }
      // The tree as this commit would leave it, by checkoutTree's own bounds: an apply that grows it past them is refused
      // here, never landed as a main the next apply couldn't load as its base.
      treeSize(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const p = join(e.parentPath, e.name); return { path: p.slice(dir.length + 1), size: statSync(p).size }; }), "would be");
      const now = side();
      const after = now.lists;
      const wrong = wrongRefs(was.refs, now.refs, listed());
      if (wrong) refuse(wrong);
      const folders = new Set(c.files.map((f) => /^modules\/[^/]+\/skills\/[^/]+(?=\/)/.exec(f)?.[0]).filter((d): d is string => !!d && existsSync(join(dir, d))));
      const inFolders = [...folders].flatMap((d) => readdirSync(join(dir, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${join(e.parentPath, e.name).slice(dir.length + 1)}`));
      // Each local skill an agent starts using, with its text and references (a reference directs the agent as SKILL.md does).
      const newly = new Set(Object.entries(after).flatMap(([k, ids]) => ids.filter((id) => !(before[k] ?? []).includes(id))));
      const enabledTexts = Object.fromEntries([...newly].flatMap((id) => {
        const [m, n] = [id.slice(0, id.indexOf(".")), id.slice(id.indexOf(".") + 1)];
        const skillDir = join(dir, "modules", m, "skills", n);
        const f = join(skillDir, "SKILL.md");
        if (!existsSync(f)) return [];
        const refDir = join(skillDir, "references");
        const refs = existsSync(refDir) ? readdirSync(refDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md")).sort((x, y) => x.name.localeCompare(y.name)).map((e) => `references/${e.name}:\n${readFileSync(join(refDir, e.name), "utf8")}`) : [];
        return [[id, [readFileSync(f, "utf8"), ...refs].join("\n\n")]];
      }));
      const local = touched.filter((m) => baseDefs[m] || manifest(m)).map((m) => authorityDiff(m, baseDefs[m], manifest(m), c.files.some((f) => f.startsWith(`modules/${m}/`) && !STEERING.test(f))))
        .filter((d) => d.changes.some((x) => x.what !== "text only"))
        .concat(appSharingChanges(was.apps, now.apps));
      return { before, after, tools: { before: was.tools, after: now.tools }, enforcement: { before: was.enforcement, after: now.enforcement }, files: [...new Set([...c.files, ...inFolders])], enabledTexts, local };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** The most of an app's change one proposal files: under the code host's 1 MB request, with room for the rest of the args. */
const APP_CHANGE_MAX = 900_000;

/** The largest instance config the kernel reads (checkoutTree; everything but a local module's code): an apply that would make it bigger can't be read as the next apply's base. */
const CONFIG_MAX_BYTES = 2 * 1024 * 1024;
function treeSize(files: { path: string; size: number }[], verb: "is" | "would be") {
  const sum = (l: typeof files) => l.reduce((n, e) => n + e.size, 0);
  if (sum(files.filter((e) => !MODULE_FILE.test(e.path) || SETTINGS_PATHS.test(e.path))) > CONFIG_MAX_BYTES) refuse(`the instance's config ${verb} over 2 MB: remove or shorten a file first`);
  if (sum(files) > TREE_MAX) refuse(`the instance's config and module files ${verb} over ${TREE_MAX >> 20} MB`);
}

/** The instance tree a compile reads, written into an empty folder: regular files only, bounded (checked before anything is written).
 * A local module's code is staged whole: compile hashes it and checks the files its manifest names. */
/** The most a staged instance tree holds: its config and its local modules' code. */
const TREE_MAX = 32 * 1024 * 1024;
export function checkoutTree(dir: string) {
  const git = (args: string[]) => new Promise<string>((ok, no) => execFile("git", ["-C", dir, ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (e, out) => (e ? no(e) : ok(String(out)))));
  return async (base: string, to: string) => {
    if (!SHA.test(base)) refuse("the instance base isn't a commit");
    const entries = (await git(["ls-tree", "-r", "-l", "-z", base, "--", "instance.yaml", "apps.yaml", "owner", "agents", "modules"])).split("\0").filter(Boolean).map((l) => {
      const m = /^(\d{6}) (\w+) ([0-9a-f]{40}) +(-|\d+)\t(.+)$/s.exec(l) ?? refuse("the instance tree didn't read");
      return { mode: m[1]!, type: m[2]!, sha: m[3]!, size: Number(m[4]), path: m[5]! };
    }).filter((e) => e.type === "blob" && (e.mode === "100644" || e.mode === "100755") && (!e.path.startsWith("modules/") || APPLY_PATHS.test(e.path)));
    treeSize(entries, "is");
    for (const e of entries) {
      if (e.path.split("/").some((part) => part === ".." || part === "")) continue;
      mkdirSync(dirname(join(to, e.path)), { recursive: true });
      writeFileSync(join(to, e.path), await git(["cat-file", "blob", e.sha]));
    }
  };
}

export function checkoutMain(dir: string) {
  const git = (args: string[]) => new Promise<string>((ok, no) => execFile("git", ["-C", dir, ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (e, out) => (e ? no(e) : ok(String(out)))));
  return async (paths: string[]) => {
    await git(["fetch", "-q", "origin", "main"]);
    const base = (await git(["rev-parse", "--verify", "origin/main^{commit}"])).trim();
    const texts = new Map<string, string>();
    for (const p of paths) {
      const entry = (await git(["ls-tree", base, "--", p])).trim();
      if (!entry) continue;
      if (!entry.startsWith("100644 blob ")) refuse(`${p} in the instance repo isn't a plain file`);
      texts.set(p, await git(["cat-file", "blob", `${base}:${p}`]));
    }
    return { base, texts };
  };
}
