// What an agent can use: one row per app, in plain words ("Reads, and sends or changes."), with "Change" opening the tools one
// level down, and "Add access" for an app it doesn't have yet. AidenHQ's own tools are one "AidenHQ" row. Save files one `grant`
// revision per connection changed (Undo on the receipt); a tool above its module's ceiling is refused with its reason.
import { useState } from "react";
import { CONNECTION_STATE } from "../../sdk/src/state-names";
import type { AgentPage } from "./kernel-agents";
import type { ConnectionTile } from "./kernel-connections";
import type { Change, SettingSubject } from "./kernel-settings";
import type { useLiveSave } from "./live-save";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { serviceFor } from "./gallery";
import { Logo } from "./Logo";
import { titleOf } from "./shared/library-title";
import { Button, Dialog, RowDrawer, Section, Tag } from "./ui";

type Grant = AgentPage["grants"][number];
type Live = ReturnType<typeof useLiveSave>;
/** One row: an app, or everything of AidenHQ's own. */
type Row = { key: string; title: string; logo?: string | undefined; conns: Grant[]; tile?: ConnectionTile | undefined };

const held = (c: Grant) => c.tools.filter((t) => t.granted);

/** What the held tools let it do, in plain words. */
export function verbs(conns: Grant[]): string {
  const classes = new Set(conns.flatMap((c) => held(c).map((t) => t.class)));
  const parts = [classes.has("read") && "reads", classes.has("write") && "sends or changes", classes.has("destructive") && "deletes"].filter((x): x is string => !!x);
  if (!parts.length) return "Nothing yet.";
  if (parts.length === 1 && classes.has("read")) return "Reads only.";
  const said = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `${said[0]!.toUpperCase()}${said.slice(1)}.`;
}

/** A tool by what it does: its name without the connection's, as words. */
const toolName = (conn: string, tool: string) => {
  return titleOf(tool.replace(new RegExp(`^${conn.replace(/[^a-z0-9_]/gi, "")}_`), "").replace(/[_.:-]+/g, " ").trim());
};

export function AgentGrants({ page, live }: { page: AgentPage; live: Live }) {
  const conns = useQuery(QUERIES.connections).data;
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  if (!page.grants.length) return null;
  const tiles = [...(conns?.tiles ?? []), ...(conns?.added ?? [])];
  const tileOf = (id: string) => tiles.find((t) => t.name === id && t.view.label !== "Built in");
  const own = page.grants.filter((c) => !tileOf(c.id));
  const rows: Row[] = [
    ...page.grants.flatMap((c): Row[] => { const tile = tileOf(c.id); return tile ? [{ key: c.id, title: tile.title, logo: serviceFor(tile.module, conns?.added.find((a) => a.name === tile.name)?.def.url)?.logo, conns: [c], tile }] : []; }),
    ...(own.length ? [{ key: "aidenhq", title: "AidenHQ", conns: own }] : []),
  ];
  const can = rows.filter((r) => r.conns.some((c) => held(c).length));
  // "Add access": what it doesn't have yet, what is already connected first.
  const cannot = rows.filter((r) => !can.includes(r)).sort((a, b) => Number(b.tile?.view.state === "connected" || !b.tile) - Number(a.tile?.view.state === "connected" || !a.tile));
  const open = rows.find((r) => r.key === editing);
  return (
    <Section title={`What ${page.profile.name} can use`} aside={cannot.length > 0 && <Button variant="primary" size="sm" onClick={() => setAdding(true)}>Add access</Button>}>
      {can.length ? (
        <ul className="list-card access">
          {can.map((r) => (
            <li key={r.key} data-row={r.key}>
              <Logo name={r.title} {...(r.logo ? { logo: r.logo } : {})} />
              <span className="li-text"><b>{r.title}</b><span>{verbs(r.conns)}{r.tile && r.tile.view.state !== "connected" && <> {r.tile.view.label}.</>}</span></span>
              <span className="li-acts"><Button size="sm" aria-label={`Change what ${page.profile.name} can do in ${r.title}`} onClick={() => setEditing(r.key)}>Change</Button></span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mod-none">{page.profile.name} can't use any app yet.</p>
      )}
      <Dialog open={adding} onClose={() => setAdding(false)} title={`Add access for ${page.profile.name}`} actions={<Button variant="quiet" onClick={() => setAdding(false)}>Close</Button>}>
        <ul className="list-card access">
          {cannot.map((r) => {
            const off = r.tile && r.tile.view.state !== "connected";
            return (
              <li key={r.key}>
                <Logo name={r.title} {...(r.logo ? { logo: r.logo } : {})} />
                <span className="li-text"><b>{r.title}</b>{off && <span>{CONNECTION_STATE.notConnected}</span>}</span>
                <span className="li-acts">
                  {off && <a className="quiet-link" href="#/connections">Connect</a>}
                  <Button size="sm" onClick={() => (setAdding(false), setEditing(r.key))}>Choose</Button>
                </span>
              </li>
            );
          })}
        </ul>
      </Dialog>
      {open && <Editor key={`${open.key}:${open.conns.map((c) => c.rev).join(".")}`} row={open} agent={page.profile} live={live} onClose={() => setEditing(null)} />}
    </Section>
  );
}

const GROUPS = [["read", "Read"], ["write", "Send or change"], ["destructive", "Delete"]] as const;

/** The tools of one app, grouped by what they do. */
function Editor({ row, agent, live, onClose }: { row: Row; agent: AgentPage["profile"]; live: Live; onClose: () => void }) {
  const id = (c: Grant, tool: string) => `${c.id}\u0000${tool}`;
  const before = new Set(row.conns.flatMap((c) => held(c).map((t) => id(c, t.name))));
  const [picked, setPicked] = useState(before);
  const [busy, setBusy] = useState(false);
  const all = row.conns.flatMap((c) => c.tools.map((t) => ({ ...t, c, key: id(c, t.name) })));
  const changed = row.conns.filter((c) => c.tools.some((t) => before.has(id(c, t.name)) !== picked.has(id(c, t.name))));
  const subject = (c: Grant): SettingSubject => ({ kind: "grant", agent: agent.id, connection: c.id });
  const save = async (changes: Change[]) => {
    setBusy(true);
    const ok = await live.save(changes).catch((e: unknown) => (live.fail(e), false));
    setBusy(false);
    if (ok) onClose();
  };
  const defaulted = row.conns.filter((c) => c.defaults !== null);
  return (
    <RowDrawer
      rowId={row.key}
      className="access-drawer"
      onClose={onClose}
      head={<b>{agent.name} and {row.title}</b>}
      foot={
        <>
          {row.tile && <a href="#/connections">Connection settings</a>}
          <span className="spacer" />
          {/* A null value resets the subject to what its module granted. */}
          {defaulted.length > 0 && <Button variant="quiet" disabled={busy} onClick={() => void save(defaulted.map((c) => ({ subject: subject(c), value: null, base: c.rev })))}>Reset to default</Button>}
          <Button variant="quiet" disabled={!changed.length} onClick={() => setPicked(before)}>Discard</Button>
          <Button variant="primary" disabled={busy || !changed.length} onClick={() => void save(changed.map((c) => ({ subject: subject(c), value: c.tools.filter((t) => picked.has(id(c, t.name))).map((t) => t.name).sort(), base: c.rev })))}>Save</Button>
        </>
      }
    >
      {live.error && <p className="live-note live-bad" role="alert">{live.error}</p>}
      {GROUPS.map(([cls, title]) => {
        const tools = all.filter((t) => t.class === cls);
        if (!tools.length) return null;
        const every = tools.every((t) => picked.has(t.key));
        return (
          <fieldset key={cls} className="access-group">
            <legend>{title}</legend>
            <Button size="sm" variant="quiet" onClick={() => setPicked((p) => new Set(every ? [...p].filter((k) => !tools.some((t) => t.key === k)) : [...p, ...tools.map((t) => t.key)]))}>{every ? "Select none" : "Select all"}<span className="sr-only"> in {title}</span></Button>
            <ul>
              {tools.map((t) => (
                <li key={t.key}>
                  <label>
                    <input type="checkbox" checked={picked.has(t.key)} onChange={(e) => setPicked((p) => new Set(e.target.checked ? [...p, t.key] : [...p].filter((k) => k !== t.key)))} /> {toolName(t.c.id, t.name)}
                  </label>
                  {t.c.defaults?.includes(t.name) && <Tag tone="accent">add-on default</Tag>}
                </li>
              ))}
            </ul>
          </fieldset>
        );
      })}
    </RowDrawer>
  );
}
