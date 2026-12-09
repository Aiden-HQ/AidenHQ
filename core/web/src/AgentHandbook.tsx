// An agent's Handbook tab: Your rules (what you want it to keep doing), the handbook it works from, and the change history.
// Both are text saved at once with "Saved · Undo"; Reset returns each to what its module ships. Memory is the agent's own: read-only.
import { useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { agentChange, agentRev, agentsApi, type AgentMemory, type AgentPage } from "./kernel-agents";
import { settingsApi, type RevisionRow } from "./kernel-settings";
import type { useLiveSave } from "./live-save";
import { SkeletonLines } from "./Skeleton";
import { Button, Disclosure, Section } from "./ui";
import { ago } from "./util";
import "./modules.css";

export function AgentHandbook({ page, live, onSignIn }: { page: AgentPage; live: ReturnType<typeof useLiveSave>; onSignIn: () => void }) {
  const key = page.profile.key;
  const name = page.profile.name;
  return (
    <div className="agp-hb">
      <TextField
        title="Your rules"
        hint={`What you want ${name} to keep doing or never do. It adds these to its handbook.`}
        field="rules"
        base={agentRev(page, "rules")}
        agentId={page.profile.id}
        value={page.rules ?? ""}
        resetNote="Removes your rules"
        live={live}
        rows={6}
      />
      <TextField title="Handbook" hint={`How ${name} works. Your module ships it; edit it only when you want your own wording.`} field="handbook" base={agentRev(page, "handbook")} agentId={page.profile.id} value={page.handbook} resetNote="Back to what the module ships" live={live} rows={14} />
      <Memory agentKey={key} name={name} onSignIn={onSignIn} />
      <History page={page} live={live} />
    </div>
  );
}

/** One text setting: edit, Save (live, with Undo on the receipt), Reset to the default. */
function TextField({ title, hint, field, value, base, agentId, resetNote, live, rows }: { title: string; hint: string; field: "rules" | "handbook"; value: string; base: number; agentId: string; resetNote: string; live: ReturnType<typeof useLiveSave>; rows: number }) {
  const [draft, setDraft] = useState(value);
  // What the page now holds replaces the draft (after a save, an undo, or a change from elsewhere); an edit in progress is kept.
  // The draft saves on the revision it was started from, so a change saved elsewhere meanwhile is refused, not overwritten.
  const [shown, setShown] = useState({ value, base });
  useEffect(() => {
    if (value !== shown.value) (setShown({ value, base }), setDraft(value));
  }, [value, base, shown.value]);
  const dirty = draft !== value;
  const send = async (v: string | null) => {
    try {
      await live.save([agentChange(agentId, field, v, shown.base)]);
    } catch (e) {
      live.fail(e);
    }
  };
  return (
    <Section title={title} hint={hint}>
      <textarea className="ui-input agp-text" aria-label={title} rows={rows} spellCheck readOnly={live.busy} value={draft} onChange={(e) => setDraft(e.target.value)} />
      <div className="agp-hb-actions">
        <Button variant="quiet" title={resetNote} disabled={live.busy} onClick={() => void send(null)}>Reset</Button>
        <Button variant="quiet" disabled={!dirty} onClick={() => setDraft(value)}>Discard</Button>
        <Button variant="primary" disabled={live.busy || !dirty || (field === "rules" && draft.trim() === "" && value === "")} onClick={() => void send(field === "rules" && draft.trim() === "" ? null : draft)}>Save</Button>
      </div>
    </Section>
  );
}

/** Who changed this agent's rules and handbook, and when: its own revisions, newest first. */
function History({ page, live }: { page: AgentPage; live: ReturnType<typeof useLiveSave> }) {
  const agentId = page.profile.id;
  const [rows, setRows] = useState<RevisionRow[] | null>(null);
  // Restore puts one change's text back as a new save on the revision this page shows, so Undo and the stale check apply.
  const restore = async (field: "rules" | "handbook", after: unknown) => {
    try {
      await live.save([agentChange(agentId, field, after, agentRev(page, field))]);
    } catch (e) {
      live.fail(e);
    }
  };
  useEffect(() => {
    void Promise.all([settingsApi.revisions(`agent:${agentId.toLowerCase()}:rules`), settingsApi.revisions(`agent:${agentId.toLowerCase()}:handbook`)]).then(
      ([a, b]) => setRows([...new Map([...a.revisions, ...b.revisions].map((r) => [r.id, r])).values()].sort((x, y) => y.seq - x.seq).slice(0, 20)),
      () => setRows([]),
    );
  }, [agentId, live.receipt]);
  // Only this agent's two text fields: a batch may also have changed its name or another agent.
  const mine = new Set([`agent:${agentId.toLowerCase()}:rules`, `agent:${agentId.toLowerCase()}:handbook`]);
  const current = new Map<string, number>();
  for (const r of rows ?? []) for (const c of r.changes) if (mine.has(c.subject) && !current.has(c.subject)) current.set(c.subject, r.seq);
  return (
    <Section title="History">
      <Disclosure summary={rows ? `${rows.length} change${rows.length === 1 ? "" : "s"}` : "Loading…"}>
        {!rows ? <SkeletonLines lines={3} /> : rows.length ? (
          <ul className="mod-changes">
            {rows.map((r) => (
              <li key={r.id}>
                <span className="mod-change-what">{r.changes.filter((c) => mine.has(c.subject)).map((c) => (c.subject.endsWith(":rules") ? "Rules" : "Handbook")).join(", ")} {r.undoes ? "restored" : r.changes.some((c) => mine.has(c.subject) && c.after === null) ? "reset to the default" : "changed"}</span>
                <span className="mod-change-who">{r.by.name}, {ago(r.at)}</span>
                {r.changes.filter((c) => mine.has(c.subject)).map((c) => (current.get(c.subject) === r.seq || typeof c.after !== "string" ? null : <Button key={c.subject} size="sm" variant="quiet" disabled={live.busy} title="Put this version back as a new change" onClick={() => void restore(c.subject.endsWith(":rules") ? "rules" : "handbook", c.after)}>Restore this version</Button>))}
              </li>
            ))}
          </ul>
        ) : <p className="mod-none">No changes yet.</p>}
      </Disclosure>
    </Section>
  );
}

/** The agent's memory, read-only: each fact with its date and its source (a link when it is one). */
function Memory({ agentKey, name, onSignIn }: { agentKey: string; name: string; onSignIn: () => void }) {
  const [m, setM] = useState<AgentMemory | null>(null);
  const [error, setError] = useState("");
  useEffect(() => void agentsApi.memory(agentKey).then(setM, (e) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))), [agentKey, onSignIn]);
  const hint = `What ${name} has learned, in every run's handbook. Ask it to remember or forget something to change it.`;
  return (
    <Section title="Memory" hint={m?.updated ? `${hint} Updated ${ago(m.updated)}.` : hint}>
      {error ? <p className="mod-none">Couldn't load the memory: {error}</p> : !m ? <SkeletonLines lines={3} /> : !m.facts.length ? <p className="mod-none">Nothing yet. {name} saves what its work teaches it here.</p> : (
        <ul className="agp-memory">
          {m.facts.map((f, i) => (
            <li key={i}>
              <span>{f.fact}</span>
              <span className="agp-memory-src">{f.date} · {f.src.startsWith("https://") ? <a href={f.src} target="_blank" rel="noreferrer noopener">{f.src}</a> : f.src}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
