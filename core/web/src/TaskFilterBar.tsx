// The Tasks filter bar: one chip per filter set (`Agent | Aiden, Rae | x`), `+ Filter` to add one, Clear all with two or more.
// A filter menu lists the six filters, then the chosen one's values to tick (several at once, with counts). On a phone the bar
// lives in a sheet behind "Filters (n)". The state filter is only offered where a card has a state (Delegated).
import { useRef, useState } from "react";
import { Popover } from "./components";
import type { Board, Card } from "./kernel-tasks";
import { shortName } from "./own-tasks";
import { FILTER_KEYS, FILTER_NAMES, LANE_NAMES, PRIORITY_NAMES, UPDATED_NAMES, chipCount, chosen, labelName, matches, withChip, type FilterKey, type Filters } from "./task-filters";
import { Dialog, Monogram } from "./ui";

type Value = { id: string; name: string; face?: string; count?: number };

/** The values a filter can take, with how many of `cards` each would match on its own. */
function valuesOf(k: FilterKey, board: Board, cards: Card[]): Value[] {
  const count = (f: Filters) => cards.filter((c) => matches(c, f, board.assignees, Date.now(), board.timezone)).length;
  switch (k) {
    case "agent":
      return [
        ...board.assignees.filter((a) => a.kind !== "me").map((a) => ({ id: a.key, name: shortName(a), face: a.name, count: count({ agent: [a.key] }) })),
        { id: "me", name: "You", face: "You", count: count({ agent: ["me"] }) },
        { id: "none", name: "Unassigned", count: count({ agent: ["none"] }) },
      ];
    case "state":
      return Object.entries(LANE_NAMES).map(([id, name]) => ({ id, name, count: count({ state: [id] }) }));
    case "label":
      return board.labels.map((l) => ({ id: l.name, name: labelName(l.name), count: count({ label: [l.name] }) }));
    case "priority":
      return Object.entries(PRIORITY_NAMES).map(([id, name]) => ({ id, name, count: count({ priority: [id] }) }));
    case "project":
      return [...board.projects.map((p) => ({ id: p.id, name: p.name, count: count({ project: [p.id] }) })), { id: "none", name: "No project", count: count({ project: ["none"] }) }];
    case "updated":
      return Object.entries(UPDATED_NAMES).map(([id, name]) => ({ id, name }));
  }
}

/** Which filters the menu offers: no project filter without projects, no state filter off Delegated. */
const offered = (board: Board, states: boolean) => FILTER_KEYS.filter((k) => (k !== "project" || board.projects.length > 0) && (k !== "state" || states));

function FilterMenu({ k, board, cards, filters, states, anchor, onPick, onSet, onClose }: { k: FilterKey | null; board: Board; cards: Card[]; filters: Filters; states: boolean; anchor: HTMLElement | null; onPick: (k: FilterKey) => void; onSet: (k: FilterKey, vals: string[]) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const find = q.trim().toLowerCase();
  const on = k ? chosen(filters, k) : [];
  const toggle = (id: string) => k && onSet(k, k === "updated" ? (on.includes(id) ? [] : [id]) : on.includes(id) ? on.filter((x) => x !== id) : [...on, id]);
  const vals = k ? valuesOf(k, board, cards).filter((v) => v.name.toLowerCase().includes(find)) : [];
  return (
    <Popover anchor={anchor} onClose={onClose} align="start" className="tf-menu">
      <input className="menu-find" autoFocus value={q} placeholder={k ? `${FILTER_NAMES[k]}…` : "Filter by…"} aria-label={k ? FILTER_NAMES[k] : "Filter by"} onChange={(e) => setQ(e.target.value)} />
      {!k && offered(board, states).filter((x) => FILTER_NAMES[x].toLowerCase().includes(find)).map((x) => <button key={x} type="button" role="menuitem" onClick={() => (setQ(""), onPick(x))}><span>{FILTER_NAMES[x]}</span></button>)}
      {k && vals.map((v) => (
        <button key={v.id} type="button" role="menuitemcheckbox" aria-checked={on.includes(v.id)} className="tf-opt" onClick={() => toggle(v.id)}>
          <span className={`tf-box${on.includes(v.id) ? " on" : ""}`} aria-hidden>{on.includes(v.id) ? "✓" : ""}</span>
          {v.face && <Monogram name={v.face} size={18} />}
          <span>{v.name}</span>
          {v.count !== undefined && <span className="menu-hint">{v.count}</span>}
        </button>
      ))}
      {k && !vals.length && <p className="menu-empty">Nothing matches.</p>}
    </Popover>
  );
}

/** The chips, `+ Filter` and Clear all. */
export function FilterChips({ filters, onChange, board, cards, states }: { filters: Filters; onChange: (f: Filters) => void; board: Board; cards: Card[]; states: boolean }) {
  const [menu, setMenu] = useState<{ key: FilterKey | null } | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const [from, setFrom] = useState<HTMLElement | null>(null);
  const set = (k: FilterKey, vals: string[]) => onChange(withChip(filters, k, vals));
  const active = FILTER_KEYS.filter((k) => chosen(filters, k).length > 0);
  const open = (key: FilterKey | null, el: HTMLElement) => (setFrom(el), setMenu({ key }));
  return (
    <div className="tf-bar">
      {active.map((k) => {
        const vals = valuesOf(k, board, cards);
        const names = chosen(filters, k).map((id) => vals.find((v) => v.id === id)?.name ?? (k === "label" ? labelName(id) : "Deleted"));
        return (
          <span key={k} className="tf-chip">
            <button type="button" className="tf-chip-k" onClick={(e) => open(k, e.currentTarget)}>{FILTER_NAMES[k]}</button>
            <button type="button" className="tf-chip-v" onClick={(e) => open(k, e.currentTarget)}>{names.join(", ")}</button>
            <button type="button" className="tf-chip-x" aria-label={`Remove ${FILTER_NAMES[k]} filter`} onClick={() => set(k, [])}>✕</button>
          </span>
        );
      })}
      <button ref={add} type="button" className="tf-add" aria-haspopup="menu" aria-expanded={!!menu} onClick={(e) => (menu ? setMenu(null) : open(null, e.currentTarget))}>+ Filter</button>
      {active.length >= 2 && <button type="button" className="tf-clear" onClick={() => onChange({})}>Clear all</button>}
      {menu && <FilterMenu key={menu.key ?? "list"} k={menu.key} board={board} cards={cards} filters={filters} states={states} anchor={from} onPick={(k) => setMenu({ key: k })} onSet={set} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** Phone: the filters in a sheet behind "Filters (n)", every filter's values ticked in place (a menu would open under the sheet). */
export function FilterSheet({ filters, onChange, board, cards, states }: { filters: Filters; onChange: (f: Filters) => void; board: Board; cards: Card[]; states: boolean }) {
  const [open, setOpen] = useState(false);
  const n = chipCount(filters);
  const toggle = (k: FilterKey, id: string) => {
    const on = chosen(filters, k);
    onChange(withChip(filters, k, k === "updated" ? (on.includes(id) ? [] : [id]) : on.includes(id) ? on.filter((x) => x !== id) : [...on, id]));
  };
  return (
    <>
      <button type="button" className="tf-add" onClick={() => setOpen(true)}>Filters{n ? ` (${n})` : ""}</button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Filters" actions={<><button type="button" className="btn" disabled={!n} onClick={() => onChange({})}>Clear</button><button type="button" className="btn primary" onClick={() => setOpen(false)}>Done</button></>}>
        <div className="tf-sheet">
          {offered(board, states).map((k) => (
            <fieldset key={k}>
              <legend>{FILTER_NAMES[k]}</legend>
              {valuesOf(k, board, cards).map((v) => (
                <label key={v.id} className="tf-opt">
                  <input type={k === "updated" ? "radio" : "checkbox"} name={`tf-${k}`} checked={chosen(filters, k).includes(v.id)} onChange={() => toggle(k, v.id)} onClick={() => k === "updated" && chosen(filters, k).includes(v.id) && toggle(k, v.id)} />
                  <span>{v.name}</span>
                  {v.count !== undefined && <span className="menu-hint">{v.count}</span>}
                </label>
              ))}
            </fieldset>
          ))}
        </div>
      </Dialog>
    </>
  );
}
