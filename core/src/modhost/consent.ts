// What installing a module hands out, read from its manifest alone (nothing run), for the Library's install dialog: each
// line is one thing the owner consents to, the serious ones (it can change data, run code on the server) first. A
// manifest's text is data: it is shown as plain lines and never read as instructions.
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === "string" ? v : "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
const names = (v: unknown, max = 12): string[] => (isMap(v) ? Object.keys(v).map((k) => text(k, 80)).filter(Boolean).slice(0, max) : []);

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

const grantLine = (who: string, connection: string, grant: unknown): ConsentLine | undefined => {
  const c = text(connection.replace(/\?$/, ""), 80);
  if (grant === "write") return { text: `${who} can read and change ${c}`, class: "serious" };
  if (grant === "read") return { text: `${who} can read ${c}`, class: "notable" };
  if (Array.isArray(grant)) return { text: `${who} can use ${c}: ${grant.map((t) => text(t, 60)).filter(Boolean).slice(0, 8).join(", ")}`, class: "serious" };
  return undefined;
};

/** The consent a manifest asks for. Never throws: a malformed field is simply left out. */
export function consentOf(man: Record<string, unknown>): Consent {
  const lines: ConsentLine[] = [];
  const needs = new Set<string>();
  const recipe = man.kind === "recipe";
  const agents = isMap(man.agents) ? Object.entries(man.agents) : [];
  for (const [key, a] of agents) {
    if (!isMap(a)) continue;
    const who = text(a.name, 80) || text(key, 80);
    if (isMap(a.connections)) for (const [c, g] of Object.entries(a.connections)) {
      const l = grantLine(who, c, g);
      if (l) lines.push(l);
    }
  }
  // A recipe runs as an existing agent, held to the tools it lists.
  if (recipe && isMap(man.uses)) for (const [c, g] of Object.entries(man.uses)) {
    const l = grantLine("It", c, g);
    if (l) lines.push(l);
  }
  // Tools a module's grants hand to agents (its own or others'): whether each reads or writes is the connection's, so they read as serious.
  if (Array.isArray(man.default_grants)) for (const g of man.default_grants) {
    if (!isMap(g) || !Array.isArray(g.tools)) continue;
    const tools = g.tools.map((t) => text(t, 80)).filter(Boolean);
    if (tools.length) lines.push({ text: `Agents are granted ${tools.slice(0, 8).join(", ")}${tools.length > 8 ? ` and ${tools.length - 8} more` : ""}`, class: "serious" });
  }
  if (recipe && man.web_search === true) lines.push({ text: "It searches the public web", class: "notable" });
  if (isMap(man.services) && Object.keys(man.services).length) lines.push({ text: `Runs its own code on your server: ${names(man.services).join(", ")}`, class: "serious" });
  if (isMap(man.worker)) lines.push({ text: "Runs its own code in the module host", class: "notable" });
  if (isMap(man.http) && Array.isArray(man.http.hosts) && man.http.hosts.length) lines.push({ text: `Reaches out to ${man.http.hosts.map((h) => text(h, 120)).filter(Boolean).slice(0, 8).join(", ")}`, class: "notable" });
  if (isMap(man.secrets) && Object.keys(man.secrets).length) lines.push({ text: `Holds credentials: ${names(man.secrets).join(", ")}`, class: "notable" });
  if (Array.isArray(man.apps) && man.apps.length) lines.push({ text: "Deploys apps on your server", class: "serious" });
  if (Array.isArray(man.requires) && man.requires.length) lines.push({ text: `Needs ${man.requires.map((r) => text(r, 80)).filter(Boolean).join(", ")} turned on`, class: "notable" });
  if (isMap(man.routines)) for (const r of Object.values(man.routines)) {
    if (!isMap(r)) continue;
    const when = Array.isArray(r.schedules) ? r.schedules.map((s) => (isMap(s) ? text(s.schedule, 80) : "")).filter(Boolean).join("; ") : "";
    lines.push({ text: `Runs on its own${when ? `: ${when}` : ""}${r.title ? ` (${text(r.title, 80)})` : ""}`, class: "plain" });
  }
  for (const c of names(man.connections)) needs.add(c);
  if (Array.isArray(man.needs)) for (const n of man.needs) if (typeof n === "string") needs.add(text(n.replace(/\?$/, ""), 80));
  const settings = isMap(man.settings) ? Object.entries(man.settings).flatMap(([key, d]) => (isMap(d) && d.default === undefined && d.required === true ? [{ key: text(key, 80), title: text(d.title, 120) || text(key, 80) }] : [])) : [];
  const rank = { serious: 0, notable: 1, plain: 2 } as const;
  return { lines: lines.map((l, i) => ({ l, i })).sort((a, b) => rank[a.l.class] - rank[b.l.class] || a.i - b.i).map((x) => x.l), needs: [...needs].filter(Boolean).slice(0, 20), settings, sample: text(man.sample, 400), recipe };
}
