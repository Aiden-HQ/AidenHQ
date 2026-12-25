import type { Brings } from "../../sdk/src/state-names.ts";
import type { Manifest } from "@aidenhq/core-sdk";

/** One agent's access around the candidate's publish: `before` and `after` as `<connection>.<tool>` with its access then and now,
 *  `proposed` what the declarations seed for it (a tool here and not in `after` is one the owner's saved choice keeps off),
 *  and `waits` the optional connections it is granted that are not connected yet. */
export type AgentAccess = { agent: string; name: string; before: { tool: string; access: string }[]; after: { tool: string; access: string }[]; proposed: string[]; waits: { connection: string; why: string }[] };
/** `consent`: each shown agent's `after` as `<connection>.<tool>:<access>`, sorted: what the install or update carries back and the publish holds to. */
export type Access = { agents: AgentAccess[]; consent: Record<string, string[]>; refused?: string };

// What installing a module hands out, for the Library: each line is one thing the owner consents to, the serious ones (it
// can change data, run code on the server) first. A listing reads only the validated manifest; the install and update
// dialogs pass the effective access (access.ts), so each grant line says what the install actually grants. A manifest's
// text is data: it is shown as plain lines and never read as instructions.
const text = (v: unknown, max: number) => (typeof v === "string" ? v : "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
const names = (v: Record<string, unknown> | undefined, max = 200): string[] => Object.keys(v ?? {}).map((k) => text(k, 80)).filter(Boolean).slice(0, max);

export type ConsentLine = { text: string; class: "serious" | "notable" | "plain" };
export type Consent = {
  lines: ConsentLine[];
  /** Connections the module declares or needs: the owner connects them after installing. */
  needs: string[];
  /** Settings with no default, which the module asks for once installed. */
  settings: { key: string; title: string }[];
  /** A recipe's sample result, shown as data. */
  sample: string;
  recipe: boolean;
  brings: Brings;
};

const grantLine = (who: string, connection: string, grant: "read" | "write" | string[]): ConsentLine => {
  const c = text(connection.replace(/\?$/, ""), 80);
  if (grant === "write") return { text: `${who} can read and change ${c}`, class: "serious" };
  if (grant === "read") return { text: `${who} can read ${c}`, class: "notable" };
  return { text: `${who} can use ${c}: ${grant.map((t) => text(t, 60)).filter(Boolean).join(", ")}`, class: "serious" };
};

const connectionOf = (tool: string) => tool.slice(0, tool.indexOf("."));
const toolOf = (tool: string) => tool.slice(tool.indexOf(".") + 1);
/** One agent's lines from what the install grants it: "can read and change" only where a write is granted, naming each
 *  tool that writes (and each that deletes), so a new one changes the line. */
function accessLines(a: AgentAccess, waits: Map<string, "read" | "write" | string[]>): ConsentLine[] {
  const who = text(a.name, 80) || text(a.agent, 80);
  const lines: ConsentLine[] = [];
  const by = new Map<string, { tool: string; access: string }[]>();
  for (const t of a.after) by.set(connectionOf(t.tool), [...(by.get(connectionOf(t.tool)) ?? []), t]);
  for (const [c, tools] of by) {
    const writes = tools.filter((t) => t.access === "write").map((t) => text(toolOf(t.tool), 60));
    const deletes = tools.filter((t) => t.access === "destructive").map((t) => text(toolOf(t.tool), 60));
    const what = [writes.length ? `writes with ${writes.join(", ")}` : "", deletes.length ? `deletes with ${deletes.join(", ")}` : ""].filter(Boolean).join("; ");
    lines.push(what ? { text: `${who} can read and change ${text(c, 80)} (${what})`, class: "serious" } : { text: `${who} can read ${text(c, 80)}`, class: "notable" });
  }
  const held = new Set(a.after.map((t) => t.tool));
  const off = new Map<string, string[]>();
  for (const t of a.proposed) if (!held.has(t)) off.set(connectionOf(t), [...(off.get(connectionOf(t)) ?? []), t.slice(t.indexOf(".") + 1)]);
  for (const [c, tools] of off) lines.push({ text: `${who} asks for ${text(c, 80)}: ${tools.map((t) => text(t, 60)).join(", ")}; your saved choice keeps it off`, class: "plain" });
  // An optional connection not connected yet: what the agent gets once it is, as its manifest grants it.
  for (const w of a.waits) {
    const g = waits.get(w.connection);
    const gets = g === "write" ? "can read and change it" : g === "read" ? "can read it" : g ? `can use ${g.map((t) => text(t, 60)).join(", ")}` : "gets what it is granted";
    lines.push({ text: `${who} waits for ${text(w.connection, 80)} (${text(w.why, 80)}); once it is, ${who} ${gets}`, class: g && g !== "read" ? "serious" : "notable" });
  }
  return lines;
}

export function bringsOf(man: Manifest): Brings {
  const has = (o: object | undefined) => Object.keys(o ?? {}).length > 0;
  if (Object.values(man.agents ?? {}).some((a) => a.teammate !== undefined)) return "agents";
  if (man.recipe) return "repeats";
  if (has(man.pages)) return "apps";
  if (has(man.routines)) return has(man.agents) || has(man.connections) ? "system" : "repeats";
  // An internal agent is the module's own code at work, not one a person gets.
  return has(man.connections) && Object.values(man.agents ?? {}).every((a) => a.internal) ? "connections" : "system";
}

/** The consent a manifest asks for; with `access`, its grant lines are the effective access the install grants. */
export function consentOf(man: Manifest, access?: Access): Consent {
  const lines: ConsentLine[] = [];
  const recipe = man.recipe !== undefined;
  if (access) {
    if (access.refused) lines.push({ text: `It can't be installed as it is: ${text(access.refused, 300)}`, class: "serious" });
    for (const a of access.agents) lines.push(...accessLines(a, new Map(Object.entries(man.agents?.[a.agent]?.connections ?? {}).map(([c, g]) => [c.replace(/\?$/, ""), g]))));
  } else {
    for (const [key, a] of Object.entries(man.agents ?? {})) {
      const who = text(a.name, 80) || text(key, 80);
      for (const [c, g] of Object.entries(a.connections ?? {})) lines.push(grantLine(who, c, g));
    }
    // Tools a module's grants hand to agents (its own or others'): whether each reads or writes is the connection's, so they read as serious.
    for (const g of man.default_grants ?? []) {
      const tools = g.tools.map((t) => text(t, 80)).filter(Boolean);
      if (tools.length) lines.push({ text: `Agents are granted ${tools.join(", ")}`, class: "serious" });
    }
  }
  // A recipe runs as an existing agent, held to the tools it lists.
  for (const [c, g] of Object.entries(man.recipe?.uses ?? {})) lines.push(grantLine("It", c, g));
  // The module's own calls with no agent in the loop (`calls.tools`, as its `calls.as` agent): a gated destructive tool among
  // them runs on its own check alone.
  const calls = Object.entries(man.calls?.tools ?? {}).flatMap(([c, ts]) => ts.map((t) => `${text(c, 80)}.${text(t, 60)}`));
  if (calls.length) lines.push({ text: `Calls on its own, with no agent${man.calls?.as ? ` (as ${text(man.calls.as, 80)})` : ""}: ${calls.join(", ")}`, class: "serious" });
  // Destructive tools that skip the AI reviewer: `review: none`, and gated tools (their own check, no review).
  for (const [c, def] of Object.entries(man.connections ?? {})) {
    const exempt = [...Object.entries(def.tools.review ?? {}).filter(([, v]) => v === "none").map(([t]) => t), ...(def.tools.gated ?? [])];
    if (exempt.length) lines.push({ text: `Changes ${text(c, 80)} without review: ${[...new Set(exempt)].map((t) => text(t, 60)).join(", ")}`, class: "serious" });
  }
  if (man.recipe?.web_search) lines.push({ text: "It searches the public web", class: "notable" });
  if (Object.keys(man.services ?? {}).length) lines.push({ text: `Runs its own code on your server: ${names(man.services).join(", ")}`, class: "serious" });
  // A worker's host calls read existing tasks (tasks.find) and the owner's name, email and signature (settings.read).
  if (man.worker) lines.push({ text: "Runs its own code in the module host, which can read your tasks and your name, email and signature", class: "serious" });
  if (man.http?.hosts.length) lines.push({ text: `Reaches out to ${man.http.hosts.map((h) => text(h, 120)).filter(Boolean).join(", ")}`, class: "notable" });
  if (Object.keys(man.secrets ?? {}).length) lines.push({ text: `Holds credentials: ${names(man.secrets).join(", ")}`, class: "notable" });
  if (man.apps?.length) lines.push({ text: "Deploys apps on your server", class: "serious" });
  if (man.requires?.length) lines.push({ text: `Needs ${man.requires.map((r) => text(r, 80)).filter(Boolean).join(", ")} turned on`, class: "notable" });
  for (const r of Object.values(man.routines ?? {})) {
    const when = (r.schedules ?? []).map((x) => text(x.schedule, 80)).filter(Boolean).join("; ");
    // A recipe's routine is held to the tools it lists (above); any other routine as another agent has all its access.
    const held = Object.entries(r.uses ?? {}).map(([c, g]) => `${text(c, 80)}: ${typeof g === "string" ? g : g.map((t) => text(t, 60)).join(", ")}`).join("; ");
    const as = man.agents?.[r.agent] || recipe ? "" : ` as ${text(r.agent, 80)}, ${held ? `held to ${held}` : "with that agent's access"}`;
    lines.push({ text: `Runs on its own${when ? `: ${when}` : ""} (${text(r.title, 80)})${as}`, class: as ? "serious" : "plain" });
  }
  const needs = new Set([...names(man.connections), ...(man.recipe?.needs ?? []).map((n) => text(n.replace(/\?$/, ""), 80))]);
  const settings = Object.entries(man.settings ?? {}).flatMap(([key, d]) => (d.default === undefined && d.required === true ? [{ key: text(key, 80), title: text(d.title, 120) || text(key, 80) }] : []));
  const rank = { serious: 0, notable: 1, plain: 2 } as const;
  return { lines: lines.map((l, i) => ({ l, i })).sort((a, b) => rank[a.l.class] - rank[b.l.class] || a.i - b.i).map((x) => x.l), needs: [...needs].filter(Boolean).slice(0, 20), settings, sample: text(man.recipe?.sample, 400), recipe, brings: bringsOf(man) };
}
