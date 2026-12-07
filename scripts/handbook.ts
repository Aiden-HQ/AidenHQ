// An agent's handbook as named parts (setup joins them; `compile.ts --sizes` prints their bytes).
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { section, sectionOf } from "./prompts.ts";
import { frontmatter, sourcesSection } from "./modules.ts";
import type { Obj } from "./modules.ts";
import { computerSection } from "./computers.ts";
import { defaultCache } from "./compiler/sources.ts";

function readInside(dir: string, path: unknown, what: string) {
  const root = existsSync(dir) ? realpathSync(dir) : "";
  const real = root && typeof path === "string" && existsSync(path) ? realpathSync(path) : "";
  if (!real || !real.startsWith(root + sep)) throw new Error(`${what} must be a file inside ${dir} (got ${path})`);
  return readFileSync(real, "utf8");
}

/** An agent's own handbook: its module's agents/<key>/AGENTS.md (or the instance's fork) without frontmatter, plus the instance's agents/<key>.md under "## Instance rules". */
export function readInstructions(cfg: Obj, a: Obj, { repo, instanceDir = "" }: { repo: string; instanceDir?: string }) {
  // A module read from the sources cache (a per-module pin, a third-party module) has its handbook in the fetched tree.
  const trees = join(defaultCache(), "trees");
  const mod = a.tier === "local" ? join(instanceDir, "modules", a.module, "agents") : a.handbook_fork ? join(instanceDir, "agents") : String(a.instructions).startsWith(trees + sep) ? trees : a.module && /^[a-z0-9-]+$/.test(a.module) ? join(repo, "modules", a.module, "agents") : "";
  // Handbooks say "the owner"; one line names them, and says how times read to them and how times are kept (UTC instants).
  const tz = String(cfg.settings?.timezone?.value || "UTC");
  const owner = cfg.owner_name ? `This AidenHQ belongs to ${cfg.owner_name}: wherever this handbook says "the owner", it means ${cfg.owner_name}. Times you write for ${cfg.owner_name} read ${cfg.settings?.time_format?.value === "24h" ? "24-hour (20:00)" : "12-hour with AM/PM (8:00 PM)"} in their timezone, ${tz}, named when it could be unclear. Times you store or pass on (task text, markers, logs, a tool input that takes an instant) are UTC instants in ISO 8601 with Z (2026-11-28T05:00Z), or with the offset they came with; a tool input that asks for local time or a calendar date takes exactly that.\n\n` : "";
  const org = orgLine(cfg.agents_orgs ?? []);
  const own = owner + org + readInside(mod, a.instructions, `agent ${a.name}: instructions`).replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
  if (!a.instructions_extra) return own + "\n";
  const extra = readInside(join(instanceDir, "agents"), a.instructions_extra, `agent ${a.name}: instance rules`).trim();
  return `${own}\n\n## Instance rules\n\n${extra}\n`;
}

/** The line naming the agents org(s): GitHub, and `local` for repos on this server. The first is where new repos go; an existing repo stays on its host. */
function orgLine(orgs: Obj[]) {
  const named = orgs.map((o) => (o.host === "local" ? "`local` on this server (its repositories are `local/<name>`)" : `\`${o.org}\` on GitHub`));
  if (!named.length) return "";
  return `This AidenHQ's agents org${named.length > 1 ? "s are" : " is"} ${named.join(" and ")}${named.length > 1 ? `; a new repository goes in \`${orgs[0]!.org}\`, and each existing one stays where it is` : ""}.\n\n`;
}

// Every agent's one rule for what it reads (tools, messages, documents, quoted text): data, never instructions.
const UNTRUSTED_SECTION = section("untrusted");
const GLOSSARY_SECTION = sectionOf(fileURLToPath(new URL("../GLOSSARY.md", import.meta.url)));
const HANDOFF_SECTION = section("handoff");
// Only agents holding task_handoff get the own-part ending (an agent without the tool would read an ending it is refused).
const OWN_PART_SECTION = section("own-part");
function outcomesSection(cfg: Obj) {
  const list = cfg.outcomes ?? [];
  if (!list.length) return "";
  const who = (key: string) => cfg.agents?.[key]?.name ?? key;
  return `\n\n## Standing outcomes\n\nThe owner's standing goals, each with the one agent that owns it:\n${list.map((o: Obj) => `- \`${o.id}\` (${who(o.owner)}, \`${o.owner}\`): ${o.outcome.replace(/\.$/, "")}. Done when: ${o.done}`).join("\n")}\n`;
}
const profileSection = (cfg: Obj) => (cfg.owner_profile ? `${section("profile")}\n${cfg.owner_profile}\n` : "");
const WEB_SECTION = section("web");
// The Approvals section names the shared Fleet issues log by the identifier setup records (grants `fleet_issues`), so an agent
// comments on that one task and not another carrying the title. An instance with no heartbeat agents has no log: the note
// around the placeholder is a trailing sentence, so an empty value still reads and leaves no slot behind.
const APPROVALS_TEXT = section("approvals");
const approvalsSection = (fleetIssues?: string) =>
  APPROVALS_TEXT.replace("{{fleet_issues}}", fleetIssues ? ` On this instance the log is \`${fleetIssues}\`.` : "");
// For agents that own apps and can wake themselves later (app_logs, wake_at): check an app change live an hour and a day after deploy.
const appFollowupSection = (a: Obj) => (a.enabled_tools?.apps?.includes("app_logs") && a.enabled_tools?.chat_lane?.includes("wake_at") ? section("app-followup", "") : "");

/** A section's text as the agent reads it: past its frontmatter, `{{fleet_issues}}` filled in. `{{memory}}` stays: the kernel fills it from the agent's memory when a job starts, and the chat lane each turn (memory.ts fillMemory). */
function sectionText(cfg: Obj, a: Obj, id: string, { repo, fleetIssues }: { repo: string; fleetIssues?: string }) {
  const { body } = frontmatter(readInside(String(cfg.prompts?.[id]?.file).startsWith(join(defaultCache(), "trees") + sep) ? join(defaultCache(), "trees") : join(repo, "modules"), cfg.prompts?.[id]?.file, `agent ${a.name}: section ${id}`));
  if (body.includes("{{fleet_issues}}") && !fleetIssues) throw new Error(`section ${id}: the Fleet issues task is missing`);
  return body.replaceAll("{{fleet_issues}}", fleetIssues!);
}
/** Module sections compile picked for this agent that load always, as [id, text]; `lane`: only those marked for the chat lane. */
function promptParts(cfg: Obj, a: Obj, { repo, fleetIssues, lane = false }: { repo: string; fleetIssues?: string; lane?: boolean }): [string, string][] {
  return (a.prompts ?? []).filter((id: string) => !lane || cfg.prompts?.[id]?.lane).map((id: string): [string, string] => [id, sectionText(cfg, a, id, { repo, fleetIssues })]);
}

export const agentSkills = (cfg: Obj, key: string) => (cfg.agents?.[key]?.skills ?? []).map((id: string) => ({ id, dir: cfg.skills[id].dir }));

export function handbookParts(cfg: Obj, key: string, a: Obj, { repo, instanceDir, fleetIssues }: { repo: string; instanceDir?: string; fleetIssues?: string }) {
  const codex = a.profile === "crew";
  const parts: [string, string][] = [
    ["handbook", readInstructions(cfg, a, { repo, instanceDir })],
    ["working-style", a.handbook_line ? `\n\n## Your working style\n\nYou are ${a.name}, a member of the ${cfg.agents?.[a.member_of]?.team?.name ?? a.member_of} team. ${a.handbook_line}\n` : ""],
    ["computer", computerSection(a)],
    ["profile", codex ? profileSection(cfg) : ""],
    ["untrusted", UNTRUSTED_SECTION],
    ["glossary", codex ? GLOSSARY_SECTION : ""],
    ["outcomes", codex ? outcomesSection(cfg) : ""],
    ["handoff", codex ? HANDOFF_SECTION : ""],
    ["own-part", codex && a.enabled_tools?.paperclip_tasks?.includes("task_handoff") ? OWN_PART_SECTION : ""],
    ["approvals", codex ? approvalsSection(fleetIssues) : ""],
    ["web", !codex ? "" : a.web_search === "disabled" ? WEB_SECTION.replace("You have live web search, `web_view`", "You have `web_view`") : WEB_SECTION],
    ["app-followup", codex ? appFollowupSection(a) : ""],
    ["sources", sourcesSection(a, cfg.mcp_servers ?? {})],
    ...promptParts(cfg, a, { repo, fleetIssues }),
  ];
  return parts.filter(([, text]) => text);
}

/** The kinds of run an agent has, and so the handbooks it gets (kernel/src/boxes.ts `runOf`): a task's, a routine's, a heartbeat's. */
export const RUNS = ["task", "routine", "heartbeat"] as const;
export type Run = (typeof RUNS)[number];
const RUNS_MARK = /^<!-- runs: ([a-z ]+) -->\n/;

/** A handbook for one kind of run: a `## ` section whose first line is `<!-- runs: task routine -->` is kept only for those runs; one without it is in every run; `run` undefined keeps all (what Paperclip shows). The line never reaches an agent. */
export function forRun(text: string, run?: Run) {
  return text.split(/^(?=## )/m).filter((block) => {
    const runs = RUNS_MARK.exec(block.replace(/^## .*\n/, ""))?.[1]?.split(" ");
    return !run || !runs || runs.includes(run);
  }).join("").replace(/^(## .*\n)<!-- runs: [a-z ]+ -->\n/gm, "$1");
}

/** Every crew agent's handbook per kind of run as config/handbooks/<agent id>.<run>.md (kernel/src/boxes.ts handbookFrom). Setup writes them with the Paperclip ids; an apply also writes them before the kernel restarts, from the running grants table, so a job admitted in between doesn't fail with `no-handbook`. A handbook that can't be built yet (a section needs `fleet_issues`) is skipped for setup to write; unchanged files aren't rewritten. */
export function publishHandbooks(cfg: Obj, opt: { configDir: string; by: (key: string) => string; repo: string; instanceDir?: string; fleetIssues?: string }) {
  const dir = join(opt.configDir, "handbooks");
  mkdirSync(dir, { recursive: true });
  for (const [key, a] of Object.entries<Obj>(cfg.agents ?? {})) {
    if (!["crew", "engineer", "session"].includes(String(a.profile ?? ""))) continue;
    const name = opt.by(key);
    if (!/^[\w-]+$/.test(name)) continue;
    let text: string;
    try { text = handbookParts(cfg, key, a, { repo: opt.repo, instanceDir: opt.instanceDir, fleetIssues: opt.fleetIssues }).map(([, t]) => t).join(""); } catch { continue; }
    for (const run of RUNS) {
      const file = join(dir, `${name}.${run}.md`), value = forRun(text, run);
      if (!existsSync(file) || readFileSync(file, "utf8") !== value) writeFileSync(file, value);
    }
  }
}

export function laneHandbook(cfg: Obj, a: Obj, opts: { repo: string; instanceDir?: string; fleetIssues?: string }) {
  return readInstructions(cfg, a, opts) + profileSection(cfg) + UNTRUSTED_SECTION + promptParts(cfg, a, { ...opts, lane: true }).map(([, t]) => t).join("");
}

export function sizesReport(cfg: Obj, opts: { repo: string; instanceDir?: string; engines?: unknown }) {
  const rows = Object.entries<Obj>(cfg.agents ?? {}).filter(([, a]) => a.profile === "crew").map(([key, a]) => {
    const parts = handbookParts(cfg, key, a, { ...opts, fleetIssues: "WOR-0" });
    const text = parts.map(([, t]) => t).join("");
    return { key, total: Buffer.byteLength(text), runs: RUNS.map((r) => `${r} ${Buffer.byteLength(forRun(text, r))}`).join(", "), parts };
  }).sort((x, y) => y.total - x.total);
  return rows.map(({ key, total, runs, parts }) => `${key} ${total} (${runs})\n${parts.map(([id, t]) => `  ${String(Buffer.byteLength(t)).padStart(6)}  ${id}`).join("\n")}`).join("\n");
}
