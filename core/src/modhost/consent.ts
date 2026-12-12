import type { Manifest } from "@aidenhq/core-sdk";

// What installing a module hands out, read from its validated manifest (nothing run), for the Library's install dialog: each
// line is one thing the owner consents to, the serious ones (it can change data, run code on the server) first. A
// manifest's text is data: it is shown as plain lines and never read as instructions.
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
};

const grantLine = (who: string, connection: string, grant: "read" | "write" | string[]): ConsentLine => {
  const c = text(connection.replace(/\?$/, ""), 80);
  if (grant === "write") return { text: `${who} can read and change ${c}`, class: "serious" };
  if (grant === "read") return { text: `${who} can read ${c}`, class: "notable" };
  return { text: `${who} can use ${c}: ${grant.map((t) => text(t, 60)).filter(Boolean).join(", ")}`, class: "serious" };
};

/** The consent a manifest asks for. */
export function consentOf(man: Manifest): Consent {
  const lines: ConsentLine[] = [];
  const recipe = man.recipe !== undefined;
  for (const [key, a] of Object.entries(man.agents ?? {})) {
    const who = text(a.name, 80) || text(key, 80);
    for (const [c, g] of Object.entries(a.connections ?? {})) lines.push(grantLine(who, c, g));
  }
  // A recipe runs as an existing agent, held to the tools it lists.
  for (const [c, g] of Object.entries(man.recipe?.uses ?? {})) lines.push(grantLine("It", c, g));
  // Tools a module's grants hand to agents (its own or others'): whether each reads or writes is the connection's, so they read as serious.
  for (const g of man.default_grants ?? []) {
    const tools = g.tools.map((t) => text(t, 80)).filter(Boolean);
    if (tools.length) lines.push({ text: `Agents are granted ${tools.join(", ")}`, class: "serious" });
  }
  if (man.recipe?.web_search) lines.push({ text: "It searches the public web", class: "notable" });
  if (Object.keys(man.services ?? {}).length) lines.push({ text: `Runs its own code on your server: ${names(man.services).join(", ")}`, class: "serious" });
  if (man.worker) lines.push({ text: "Runs its own code in the module host", class: "notable" });
  if (man.http?.hosts.length) lines.push({ text: `Reaches out to ${man.http.hosts.map((h) => text(h, 120)).filter(Boolean).join(", ")}`, class: "notable" });
  if (Object.keys(man.secrets ?? {}).length) lines.push({ text: `Holds credentials: ${names(man.secrets).join(", ")}`, class: "notable" });
  if (man.apps?.length) lines.push({ text: "Deploys apps on your server", class: "serious" });
  if (man.requires?.length) lines.push({ text: `Needs ${man.requires.map((r) => text(r, 80)).filter(Boolean).join(", ")} turned on`, class: "notable" });
  for (const r of Object.values(man.routines ?? {})) {
    const when = (r.schedules ?? []).map((x) => text(x.schedule, 80)).filter(Boolean).join("; ");
    lines.push({ text: `Runs on its own${when ? `: ${when}` : ""} (${text(r.title, 80)})`, class: "plain" });
  }
  const needs = new Set([...names(man.connections), ...(man.recipe?.needs ?? []).map((n) => text(n.replace(/\?$/, ""), 80))]);
  const settings = Object.entries(man.settings ?? {}).flatMap(([key, d]) => (d.default === undefined && d.required === true ? [{ key: text(key, 80), title: text(d.title, 120) || text(key, 80) }] : []));
  const rank = { serious: 0, notable: 1, plain: 2 } as const;
  return { lines: lines.map((l, i) => ({ l, i })).sort((a, b) => rank[a.l.class] - rank[b.l.class] || a.i - b.i).map((x) => x.l), needs: [...needs].filter(Boolean).slice(0, 20), settings, sample: text(man.recipe?.sample, 400), recipe };
}
