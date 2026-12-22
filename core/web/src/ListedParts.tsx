// The two choices an added connection shares between the Add form and its own dialog: which tools are on and how each is
// treated (read, write, destructive), and which agents use it. Words are plain; ids never show.
import { Checks, Select, Switch, Tag } from "./ui";
import type { AgentChoice, Grants, ToolClass } from "./kernel-added";
import "./listed-connections.css";

export interface ToolRow { name: string; class: ToolClass; on: boolean; description?: string; isNew?: boolean; /** What the vendor said at the test that made this row (its proposed class and description): a re-test keeps the owner's switches only on a tool that says the same. */ seen?: string }

/** More than this many tools on one connection cost every agent that has it context, so the form says so. */
const MANY_TOOLS = 20;

const CLASSES: readonly (readonly [ToolClass, string])[] = [
  ["read", "Read"],
  ["write", "Write"],
  ["destructive", "Destructive, reviewed"],
];

/** `fixedClass`: the kernel serves each tool in a class of its own (an HTTP API's), so only on and off are the owner's. */
export function ToolsEditor({ tools, onChange, disabled, fixedClass }: { tools: ToolRow[]; onChange: (t: ToolRow[]) => void; disabled?: boolean; fixedClass?: boolean }) {
  const set = (name: string, patch: Partial<ToolRow>) => onChange(tools.map((t) => (t.name === name ? { ...t, ...patch } : t)));
  const on = tools.filter((t) => t.on).length;
  return (
    <div className="lc-tools">
      <p className="lc-count">
        {on} of {tools.length} tools on
        {tools.length > MANY_TOOLS && <span className="lc-warn">That is a lot of tools. Every agent that uses this carries all of them, and fewer means better choices: switch off the ones you don't need.</span>}
      </p>
      <ul className="lc-tool-list">
        {tools.map((t) => (
          <li key={t.name} className={`lc-tool${t.on ? "" : " off"}`}>
            <span className="lc-tool-text">
              <code>{t.name}</code>
              {t.isNew && <Tag tone="accent">New</Tag>}
              {t.description && <span className="lc-tool-desc">{t.description}</span>}
            </span>
            <Select className="lc-tool-class" value={t.class} options={CLASSES} disabled={disabled || !t.on || fixedClass} aria-label={`How ${t.name} is treated`} onChange={(v) => set(t.name, { class: v })} />
            <Switch on={t.on} disabled={disabled} label={`Use ${t.name}`} onChange={(v) => set(t.name, { on: v })} />
          </li>
        ))}
      </ul>
    </div>
  );
}

const hasWrites = (tools: { class: ToolClass; on: boolean }[]) => tools.some((t) => t.on && t.class === "write");

/** Whether "Reads and writes" is offered: an MCP server only once its confirmed tools include a write (an HTTP API has none:
 * its request tool is granted by name). An unconfirmed list (`[]` before sign-in or Refresh) keeps the choice. */
export const canWriteGrants = (kind: "mcp" | "http", tools: { class: ToolClass; on: boolean }[] | null) => kind !== "http" && (tools === null || tools.length === 0 || hasWrites(tools));

/** Destructive tools an agent may run by name must still exist and be on and destructive. */
export function cleanGrants(grants: Grants, tools: { name: string; class: ToolClass; on: boolean }[], kind: "mcp" | "http"): Grants {
  const live = new Set(tools.filter((t) => t.on && t.class === "destructive").map((t) => t.name));
  // A confirmed MCP tool list with no write tool on has nothing to write: "reads and writes" saves as plain reads. An HTTP
  // API's request tool is destructive, so it is granted by name, never by the write choice.
  const writes = canWriteGrants(kind, tools);
  return Object.fromEntries(Object.entries(grants).map(([id, g]) => {
    const d = (g.destructive ?? []).filter((n) => live.has(n));
    return [id, { access: g.access === "write" && !writes ? "read" as const : g.access, ...(d.length ? { destructive: d } : {}) }] as const;
  }));
}

type Use = "off" | "read" | "write";
const USES: readonly (readonly [Use, string])[] = [
  ["off", "Doesn't use it"],
  ["read", "Reads"],
  ["write", "Reads and writes"],
];

/** Who uses it: each agent's access, and the destructive tools an agent is given by name (no others reach it). */
/** An agent as a picker shows it: its persona and its role, "Rhea (Researcher)"; a hidden agent has no role, so just its name. */
const agentLabel = (a: { name: string; job?: string | null }) => (a.job ? `${a.name} (${a.job})` : a.name);

/** `canWrite`: some tool is on that writes; without one, "Reads and writes" isn't offered and a write grant shows as Reads. */
export function WhoUses({ agents, grants, onChange, destructive, disabled, canWrite = true }: { agents: AgentChoice[]; grants: Grants; onChange: (g: Grants) => void; destructive: string[]; disabled?: boolean; canWrite?: boolean }) {
  const set = (id: string, use: Use) => {
    const next = { ...grants };
    if (use === "off") delete next[id];
    else next[id] = { access: use, ...(next[id]?.destructive?.length ? { destructive: next[id]!.destructive } : {}) };
    onChange(next);
  };
  if (!agents.length) return <p className="lc-muted">No agents are set up yet, so nobody can use this.</p>;
  return (
    <ul className="lc-who">
      {agents.map((a) => {
        const g = grants[a.id];
        return (
          <li key={a.id} className="lc-who-row">
            <span className="lc-who-name">{agentLabel(a)}</span>
            <Select value={g?.access === "write" && !canWrite ? "read" : g?.access ?? "off"} options={canWrite ? USES : USES.filter(([u]) => u !== "write")} disabled={disabled} aria-label={`What ${agentLabel(a)} may do`} onChange={(v) => set(a.id, v)} />
            {g && destructive.length > 0 && (
              <div className="lc-who-destructive">
                <span className="lc-muted">Also may run, by name</span>
                <Checks
                  label={`Destructive tools ${agentLabel(a)} may run`}
                  options={destructive}
                  value={g.destructive ?? []}
                  disabled={disabled}
                  onChange={(v) => onChange({ ...grants, [a.id]: { access: g.access, ...(v.length ? { destructive: v } : {}) } })}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
