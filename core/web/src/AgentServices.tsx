// An agent's Services card: the jobs it does for people outside your team, one row each, with who may use it (Off, Team or Anyone)
// and the same choice for each thing it can do. A module sets the widest audience; this only narrows it. One Save files the whole
// card as the `agent_offers` setting.
import { useState } from "react";
import type { AgentServices as Card, ServiceRow } from "./kernel-agents";
import type { useLiveSave } from "./live-save";
import { Button, Section, Segmented } from "./ui";
import "./agent-services.css";

type Cell = "off" | "team" | "anyone";
const ORDER: Cell[] = ["off", "team", "anyone"];
const WORD: Record<Cell, string> = { off: "Off", team: "Team", anyone: "Anyone" };
const rank = (c: Cell) => ORDER.indexOf(c);
const narrower = (a: Cell, b: Cell): Cell => (rank(a) <= rank(b) ? a : b);
const choices = (upTo: Cell) => ORDER.filter((c) => rank(c) <= rank(upTo)).map((c) => [c, WORD[c]] as const);

// `on` and `to` apart: switching a service off keeps the audience and the capability choices it had.
type Draft = Record<string, { on: boolean; to: "team" | "anyone"; caps: Record<string, Cell> }>;
const draftOf = (rows: ServiceRow[]): Draft => Object.fromEntries(rows.map((r) => [r.offer, { on: r.on, to: r.to, caps: Object.fromEntries(r.caps.map((c) => [c.tool, c.cell])) }]));

/** The agent's entries of the setting for what the draft chose; a choice equal to the module's own is left out, so a module's later widening is the owner's to take. */
function entriesOf(rows: ServiceRow[], draft: Draft, saved: Record<string, unknown>) {
  // What is saved for an offer or capability the card doesn't show (its tool is unavailable for now) is kept as it was.
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(saved).filter(([offer]) => !rows.some((r) => r.offer === offer)).map(([offer, e]) => [offer, e]));
  for (const r of rows) {
    const d = draft[r.offer];
    if (!d) continue;
    const entry = saved[r.offer];
    const was = entry && typeof entry === "object" && "uses" in entry ? entry.uses : undefined;
    const kept = (was && typeof was === "object" ? Object.entries(was) : []).filter(([tool]) => !r.caps.some((c) => c.tool === tool));
    const e: Record<string, unknown> = {};
    if (!d.on) e.on = false;
    if (d.to !== r.ceiling) e.to = d.to;
    const uses = Object.fromEntries(r.caps.flatMap((c) => (d.caps[c.tool] !== undefined && d.caps[c.tool] !== c.ceiling ? [[c.tool, d.caps[c.tool]]] : [])));
    if (kept.length || Object.keys(uses).length) e.uses = { ...Object.fromEntries(kept), ...uses };
    if (Object.keys(e).length) out[r.offer] = e;
  }
  return out;
}

export function AgentServices({ agentKey, name, card, live }: { agentKey: string; name: string; card: Card; live: ReturnType<typeof useLiveSave> }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(card.rows));
  const mine = card.saved[agentKey] ?? {};
  const entries = entriesOf(card.rows, draft, mine);
  const dirty = JSON.stringify(entries) !== JSON.stringify(entriesOf(card.rows, draftOf(card.rows), mine));
  const set = (offer: string, f: (d: Draft[string]) => Draft[string]) => setDraft((p) => ({ ...p, [offer]: f(p[offer] ?? { on: false, to: "team", caps: {} }) }));
  const save = () => {
    const value = { ...card.saved, [agentKey]: entries };
    if (!Object.keys(entries).length) delete value[agentKey];
    void live.save([{ subject: { kind: "setting", key: "agent_offers" }, value, base: card.rev }]);
  };
  return (
    <Section title={`Who can ask ${name}`} hint={`What ${name} does for people outside your team. Team is people in your workspace; Anyone includes people outside it.`}>
      <div className="agp-svc">
        <ul className="agp-svc-list">
          {card.rows.map((r) => {
            const d = draft[r.offer] ?? { on: false, to: "team" as const, caps: {} };
            const on = d.on;
            return (
              <li key={r.offer} className="agp-svc-row">
                <div className="agp-svc-head">
                  <div className="agp-svc-title">
                    <strong>{r.title}</strong>
                    {r.what && <span>{r.what}</span>}
                  </div>
                  <Segmented label={`${r.title}: who may use it`} options={choices(r.ceiling)} value={on ? d.to : "off"} disabled={live.busy} onChange={(c) => set(r.offer, (x) => (c === "off" ? { ...x, on: false } : { ...x, on: true, to: c }))} />
                </div>
                {on && r.caps.length > 0 && (
                  <ul className="agp-svc-caps">
                    {r.caps.filter((c) => c.ceiling !== "off").map((c) => (
                      <li key={c.tool}>
                        <span>{c.label}</span>
                        <Segmented label={`${r.title}: who may use "${c.label}"`} options={choices(narrower(c.ceiling, d.to))} value={narrower(d.caps[c.tool] ?? c.cell, d.to)} disabled={live.busy} onChange={(cell) => set(r.offer, (x) => ({ ...x, caps: { ...x.caps, [c.tool]: cell } }))} />
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
        {dirty && (
          <div className="agp-field">
            <Button variant="primary" disabled={live.busy} onClick={save}>Save services</Button>
            <span className="agp-note">Saving ends any conversation a changed service is already having.</span>
          </div>
        )}
      </div>
    </Section>
  );
}
