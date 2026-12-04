// The two choices an added connection shares between the Add form and its own dialog: which tools are on and how each is
// treated (read, write, destructive), and which agents use it. Words are plain; ids never show.
import { Checks, Select, Switch, Tag } from "./ui";
import type { AgentChoice, Grants, ToolClass } from "../../src/listed-connections";
import "./listed-connections.css";

export interface ToolRow { name: string; class: ToolClass; on: boolean; description?: string; isNew?: boolean; /** The schema the vendor sent at the test that made this row: a re-test compares it, so an unchanged tool keeps the owner's switches. */ inputSchema?: unknown }

/** More than this many tools on one connection cost every agent that has it context, so the form says so. */
const MANY_TOOLS = 20;

const CLASSES: readonly (readonly [ToolClass, string])[] = [
  ["read", "Read"],
  ["write", "Write, reviewed"],
  ["destructive", "Destructive"],
];

export function ToolsEditor({ tools, onChange, disabled }: { tools: ToolRow[]; onChange: (t: ToolRow[]) => void; disabled?: boolean }) {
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
            <Select className="lc-tool-class" value={t.class} options={CLASSES} disabled={disabled || !t.on} aria-label={`How ${t.name} is treated`} onChange={(v) => set(t.name, { class: v })} />
            <Switch on={t.on} disabled={disabled} label={`Use ${t.name}`} onChange={(v) => set(t.name, { on: v })} />
          </li>
        ))}
      </ul>
    </div>
  );
}

type Use = "off" | "read" | "write";
const USES: readonly (readonly [Use, string])[] = [
  ["off", "Doesn't use it"],
  ["read", "Reads"],
  ["write", "Reads and reviewed writes"],
];

/** Who uses it: each agent's access, and the destructive tools an agent is given by name (no others reach it). */
/** An agent as a picker shows it: its persona and its role, "Rhea (Researcher)"; a hidden agent has no role, so just its name. */
export const agentLabel = (a: { name: string; job?: string | null }) => (a.job ? `${a.name} (${a.job})` : a.name);

/** `canWrite`: some tool is on that writes; without one, "Reads and reviewed writes" isn't offered and a write grant shows as Reads. */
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
            <Select value={(g?.access === "write" && !canWrite ? "read" : g?.access ?? "off") as Use} options={canWrite ? USES : USES.filter(([u]) => u !== "write")} disabled={disabled} aria-label={`What ${agentLabel(a)} may do`} onChange={(v) => set(a.id, v)} />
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

/** The default grants of a new connection: each agent the kernel marks with a default starts ticked at it. */
export const defaultGrants = (agents: AgentChoice[]): Grants => Object.fromEntries(agents.flatMap((a) => (a.default ? [[a.id, { access: a.default }] as const] : [])));
