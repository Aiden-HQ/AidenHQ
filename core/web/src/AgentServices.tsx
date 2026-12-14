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

type Draft = Record<string, { to: Cell; caps: Record<string, Cell> }>;
const draftOf = (rows: ServiceRow[]): Draft => Object.fromEntries(rows.map((r) => [r.offer, { to: r.on ? r.to : "off", caps: Object.fromEntries(r.caps.map((c) => [c.tool, c.cell])) }]));

/** The agent's entries of the setting for what the draft chose; a choice equal to the module's own is left out, so a module's later widening is the owner's to take. */
function entriesOf(rows: ServiceRow[], draft: Draft) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const r of rows) {
    const d = draft[r.offer];
    if (!d) continue;
    if (d.to === "off") {
      out[r.offer] = { on: false };
      continue;
    }
    const e: Record<string, unknown> = {};
    if (d.to !== r.ceiling) e.to = d.to;
    const uses = Object.fromEntries(r.caps.flatMap((c) => (d.caps[c.tool] !== undefined && d.caps[c.tool] !== c.ceiling ? [[c.tool, d.caps[c.tool]]] : [])));
    if (Object.keys(uses).length) e.uses = uses;
    if (Object.keys(e).length) out[r.offer] = e;
  }
  return out;
}

export function AgentServices({ agentKey, name, card, live }: { agentKey: string; name: string; card: Card; live: ReturnType<typeof useLiveSave> }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(card.rows));
  const entries = entriesOf(card.rows, draft);
  const saved = entriesOf(card.rows, draftOf(card.rows));
  const dirty = JSON.stringify(entries) !== JSON.stringify(saved);
  const set = (offer: string, f: (d: Draft[string]) => Draft[string]) => setDraft((p) => ({ ...p, [offer]: f(p[offer] ?? { to: "off", caps: {} }) }));
  const save = () => {
    const value = { ...card.saved, [agentKey]: entries };
    if (!Object.keys(entries).length) delete value[agentKey];
    void live.save([{ subject: { kind: "setting", key: "agent_offers" }, value, base: card.rev }]);
  };
  return (
    <Section title="Services" hint={`What ${name} does for people outside your team. Team is people in your workspace; Anyone includes people outside it.`}>
      <div className="agp-svc">
        <ul className="agp-svc-list">
          {card.rows.map((r) => {
            const d = draft[r.offer] ?? { to: "off" as Cell, caps: {} };
            const on = d.to !== "off";
            return (
              <li key={r.offer} className="agp-svc-row">
                <div className="agp-svc-head">
                  <div className="agp-svc-title">
                    <strong>{r.title}</strong>
                    {r.what && <span>{r.what}</span>}
                  </div>
                  <Segmented label={`${r.title}: who may use it`} options={choices(r.ceiling)} value={d.to} disabled={live.busy} onChange={(to) => set(r.offer, (x) => ({ ...x, to }))} />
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
        <div className="agp-field">
          <Button variant="primary" disabled={live.busy || !dirty} onClick={save}>Save services</Button>
          <span className="agp-note">Saving ends any conversation a changed service is already having.</span>
        </div>
      </div>
    </Section>
  );
}
