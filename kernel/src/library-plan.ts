// What installing a catalog entry hands out, as the Library's install dialog shows it (owner, 2026-11-28: "highlight every
// permission, especially the serious ones"): the module's authority diff (scripts/compiler/authority.ts, the apply card's
// lines) and, for each routine, the tools of the agent it runs as after the install compiled: a recipe's declared tools, any
// other routine its agent's whole grant. Built from a real compile of the instance with the install written in
// (settings-change.ts libraryPlan); the board renders it and computes nothing. Pure.
import { createHash } from "node:crypto";
import { authorityDiff } from "../../scripts/compiler/authority.ts";

type Dict = Record<string, any>;
export type LineClass = "serious" | "notable" | "plain";
export type Line = { text: string; class: LineClass };
export type LibraryRoutine = { key: string; title: string; agent: string; schedule: string; tools: Record<string, string[]> };
export type LibraryAuthority = { lines: Line[]; agents: string[]; services: string[]; secrets: string[]; writes: string[]; routines: LibraryRoutine[] };
export type Tuple = { url: string; path: string; sha: string };

/** The owner's own channel: a run messaging the owner hands out nothing. */
const OWNER_CHANNEL = "owner_channel";
const RANK: Record<LineClass, number> = { serious: 0, notable: 1, plain: 2 };

/**
 * `def`: the module.yaml as installed; `origin`: where it comes from (marketplace, sha, tier) for the diff's first line; `row`:
 * its compiled catalog row; `compiled`: the compiled config (paperclip.yaml) with the install in it.
 */
export function libraryAuthority(name: string, def: Dict, origin: string | undefined, row: Dict, compiled: Dict, deps: { name: string; def: Dict; row: Dict }[] = []): LibraryAuthority {
  const diff = (n: string, x: Dict, o?: string): Line[] => authorityDiff(n, undefined, x, true, [], { head: o }).changes
    .filter((c) => !/^code changes$/.test(c.what))
    .map((c) => ({ text: n === name ? c.what : `${n}: ${c.what}`, class: c.owner ? "serious" : "plain" }));
  const lines: Line[] = diff(name, def, origin);
  // A module its requires turn on with it: named, and everything it hands out too.
  for (const dep of deps) lines.push({ text: `Also turns on ${dep.name}`, class: "serious" }, ...diff(dep.name, dep.def));
  const routines: LibraryRoutine[] = [];
  // The routines of the entry and of every module it turns on: what runs, as whom, with which tools.
  for (const key of [row, ...deps.map((x) => x.row)].flatMap((r) => (r.routines ?? []) as string[])) {
    const r = compiled.routines?.[key];
    if (!r) continue;
    const agent = compiled.agents?.[r.agent] ?? {};
    const who = String(agent.name ?? r.agent);
    const tools: Record<string, string[]> = r.tools ?? agent.enabled_tools ?? {};
    // Its compiled triggers (compile parsed the English into cron lines).
    routines.push({ key, title: String(r.title ?? key), agent: String(r.agent), schedule: (r.schedules ?? []).map((x: { cron: string }) => x.cron).join(", "), tools });
    if (!r.tools) lines.push({ text: `${who} runs it with every tool ${who} holds`, class: "serious" });
    // A recipe's run searches the web only when its recipe declares it (web_search: true): what it searches can leave the instance.
    if (r.tools && r.web) lines.push({ text: `${who} searches the public web`, class: "notable" });
    for (const [c, list] of Object.entries(tools)) {
      const tags = compiled.mcp_servers?.[c]?.tools ?? {};
      const writes = list.filter((t) => [...(tags.write ?? []), ...(tags.destructive ?? [])].includes(t));
      const reads = list.filter((t) => !writes.includes(t));
      if (c === OWNER_CHANNEL) { lines.push({ text: "Sends you a message", class: "plain" }); continue; }
      // A tool the connection doesn't tag read counts as a write (fail closed).
      const acts = [...writes, ...reads.filter((t) => !(tags.read ?? []).includes(t))];
      if (acts.length) lines.push({ text: `${who} can act on ${c}: ${acts.join(", ")}`, class: "serious" });
      const plainReads = reads.filter((t) => (tags.read ?? []).includes(t));
      if (plainReads.length) lines.push({ text: `${who} reads ${c}: ${plainReads.join(", ")}`, class: "notable" });
    }
    if (routines.at(-1)!.schedule) lines.push({ text: `Runs on its own: ${routines.at(-1)!.schedule}`, class: "plain" });
  }
  return {
    lines: lines.map((l, i) => ({ l, i })).sort((a, b) => RANK[a.l.class] - RANK[b.l.class] || a.i - b.i).map((x) => x.l),
    agents: [row, ...deps.map((x) => x.row)].flatMap((r) => r.agents ?? []), services: [def, ...deps.map((x) => x.def)].flatMap((x) => Object.keys(x.services?.run ?? {})),
    secrets: [row, ...deps.map((x) => x.row)].flatMap((r) => r.secrets ?? []), writes: [row, ...deps.map((x) => x.row)].flatMap((r) => Object.keys(r.writes ?? {})), routines,
  };
}

/** What an install binds to: the entry, its tuple and everything the dialog showed. */
export const planDigest = (entry: string, tuple: Tuple, authority: LibraryAuthority) => createHash("sha256").update(JSON.stringify({ entry, tuple, authority })).digest("hex");
