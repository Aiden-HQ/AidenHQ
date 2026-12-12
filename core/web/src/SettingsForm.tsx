// One card of settings on one page: a row per setting (title, one-line help, its control flush right), one local draft and
// one Save/Discard bar. Save files every touched subject in one `POST /api/settings`, each on the revision the draft was
// made from; the bar then becomes a receipt ("Saved", with Undo for 30 s). A stale base shows the value that is there now
// with "Use <theirs>" and "Keep mine"; the draft stays until one is chosen. The rows come from `GET /api/settings`
// (`SettingRow`), so what a control is follows the setting's declaration.
import { hasBounds, numberProblem, settingProblem } from "../../sdk/src/setting-checks";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { repoValue } from "../../sdk/src/repo-name";
import { useLiveSave } from "./live-save";
import { settingsApi, type Change, type SettingRow } from "./kernel-settings";
import { effective, hostWords, rowTitle, valueText } from "./settings-format";
import { when, errText, isRecord } from "./util";
import { Button, Checks, Disclosure, FieldRow, Input, Segmented, Select, Switch } from "./ui";
import "./settings-live.css";

/** How one row differs from its declaration: its words, its control, a unit. */
export interface RowOpts {
  /** The control takes the row's full width under its words (a list). */
  wide?: boolean;
  /** Replaces the first sentence of the setting's doc. */
  sub?: ReactNode;
  /** Words for a choice's stored values ("tier0" is "Safe writes only"). */
  labels?: Record<string, string>;
  /** Choices no longer offered: shown only while the setting still holds one. */
  retired?: string[];
  prefix?: string;
  placeholder?: string;
  /** The value may not be empty (beyond the setting's own `required`). */
  required?: boolean;
  /** A control of its own: the draft value, and how to change it. */
  control?: (value: unknown, set: (v: unknown) => void) => ReactNode;
  /** A row that is information, not a setting: shown and never saved. */
  readonly?: ReactNode;
  /** Shown under the row's words (what has been used against a limit). */
  below?: ReactNode;
}

/** The first sentence of a setting's doc, for the one-line help (the whole doc is its hover). */
const firstSentence = (doc?: string) => {
  const t = (doc ?? "").replace(/\s+/g, " ").trim();
  const m = /^(.{20,160}?[.:;])(\s|$)/.exec(t);
  return m ? m[1]!.replace(/[:;]$/, ".") : t.length > 160 ? `${t.slice(0, 157)}…` : t;
};
/** The value that landed elsewhere: a map or list whole (its summary could read the same as the draft), anything else in words. */
const theirsText = (v: unknown, choices?: readonly unknown[], labels?: Record<string, string>) => (v && typeof v === "object" ? JSON.stringify(v) : valueText(v, choices, labels));
const words = (v: unknown) => String(v).replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

const textOf = (v: unknown) => (Array.isArray(v) ? v.join(", ") : v === null || v === undefined ? "" : String(v));
const multi = (r: SettingRow) => Array.isArray(effective(r)) && Boolean(r.decl?.values?.length);
const isChoice = (r: SettingRow) => Boolean(r.decl?.values?.length) && !multi(r);
/** A list of names, or of maps that hold only the entry field and its agent: anything with other fields is edited as JSON. */
const isEntryList = (r: SettingRow) => {
  const v = effective(r);
  const keys = new Set([r.decl?.entry, "agent"]);
  return Boolean(r.decl?.entry) && Array.isArray(v) && v.every((x) => !x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).every((k) => keys.has(k)));
};
const isBoolean = (r: SettingRow) => r.decl?.type === "boolean" || typeof effective(r) === "boolean";
/** A map or a list of maps: edited as JSON, never as a row of text. */
const isStructured = (r: SettingRow) => {
  const v = effective(r);
  // An array nothing has set yet, or one whose items hold a comma, would not survive the row's comma-separated text.
  const list = Array.isArray(v) ? v.some((x) => (x && typeof x === "object") || (typeof x === "string" && x.includes(","))) : v == null && r.decl?.type === "array" && !r.decl.values?.length && !r.decl.entry;
  return !isEntryList(r) && (r.decl?.type === "object" || list || (Boolean(v) && typeof v === "object" && !Array.isArray(v)));
};
const isNumber = (r: SettingRow) => r.decl?.type === "number" || typeof effective(r) === "number" || hasBounds(r.decl);

const holdsValue = (r: SettingRow, o: RowOpts) => isChoice(r) || multi(r) || isEntryList(r) || isBoolean(r) || isStructured(r) || Boolean(o.control);
/** The value a row sends: a held value as it is, text parsed back to the setting's type. */
const typed = (r: SettingRow, o: RowOpts, draft: unknown): unknown => {
  if (holdsValue(r, o)) return draft;
  const text = String(draft ?? "").trim();
  // An emptied number is no number (Number("") is 0): it stays a problem until the owner types one.
  if (isNumber(r)) return text ? Number(text) : Number.NaN;
  // A repository setting takes the addresses people paste and keeps owner/name (the kernel does the same on save).
  const value = (v: unknown) => (r.decl?.repo ? repoValue(v) : v);
  if (Array.isArray(effective(r))) return value(text.split(",").map((x) => x.trim()).filter(Boolean));
  if (r.decl?.type === "url" && !text) return null;
  return value(text);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");

type Entry = Record<string, unknown>;
const entriesOf = (r: SettingRow, v: unknown): Entry[] =>
  (Array.isArray(v) ? v : []).map((x) => (isRecord(x) ? { ...x } : { [r.decl!.entry!]: x }));
/** An entry's fields: its entry field, and `agent` unless that is the entry field. */
const entryFields = (r: SettingRow) => (r.decl!.entry === "agent" ? ["agent"] : [r.decl!.entry!, "agent"]);
function entryProblem(r: SettingRow, v: unknown): string | null {
  const entries = entriesOf(r, v);
  const field = r.decl!.entry!;
  const bad = entries.find((e) => {
    const x = e[field];
    return (r.decl?.pattern !== undefined && (x === undefined || x === "" || !new RegExp(r.decl.pattern).test(String(x)))) || (entryFields(r).includes("agent") && !e.agent);
  });
  if (bad) return r.decl?.pattern ? `a value like ${r.decl.pattern} and an agent for each entry` : "a value and an agent for each entry";
  const seen = new Set<string>();
  return entries.some((e) => (seen.has(String(e[field]).toLowerCase()) ? true : (seen.add(String(e[field]).toLowerCase()), false))) ? "a different value for each entry" : null;
}

function EntryField({ field, agents, value, set, disabled }: { field: string; agents: string[]; value: unknown; set: (v: string) => void; disabled: boolean }) {
  const label = words(field);
  if (field === "agent") {
    const known = agents.includes(String(value ?? ""));
    return (
      <Select
        value={known || !value ? String(value ?? "") : "__other"}
        options={[["", "Pick an agent"], ...agents.map((a) => [a, a] as const), ...(known || !value ? [] : [["__other", String(value)] as const])]}
        onChange={(v) => set(v === "__other" ? String(value ?? "") : v)}
        disabled={disabled}
        aria-label={label}
      />
    );
  }
  return <Input value={String(value ?? "")} onChange={(e) => set(e.target.value)} disabled={disabled} spellCheck={false} aria-label={label} />;
}

/** A list of entries: one row per entry with its fields and Remove, then Add. A key the editor doesn't know is kept as it is. */
function EntryListEditor({ r, agents, value, set, disabled }: { r: SettingRow; agents: string[]; value: unknown; set: (v: unknown) => void; disabled: boolean }) {
  const entries = entriesOf(r, value);
  const name = rowTitle(r);
  const fields = entryFields(r);
  const fieldsOf = (e: Entry) => [...Object.keys(e), ...fields.filter((f) => !(f in e))];
  const write = (i: number, field: string, v: string) => set(entries.map((e, j) => (j === i ? { ...e, [field]: v } : e)));
  return (
    <div className="st-entries" role="group" aria-label={name}>
      {entries.map((e, i) => (
        <div className="st-entry" key={i}>
          <div className="st-entry-fields">
            {fieldsOf(e).map((f) => (
              <EntryField key={f} field={f} agents={agents} value={e[f]} set={(v) => write(i, f, v)} disabled={disabled} />
            ))}
          </div>
          <button type="button" className="btn btn-quiet st-entry-remove" aria-label={`Remove ${name} entry ${i + 1}`} disabled={disabled} onClick={() => set(entries.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <button type="button" className="btn st-entry-add" disabled={disabled} onClick={() => set([...entries, Object.fromEntries(fields.map((f) => [f, ""]))])}>Add entry</button>
    </div>
  );
}

/** Why the value can't be saved, in words that finish "Needs …", or null. The form's own rules (a required row, an agent and a different name for each entry) come first; the rest is the kernel's (`settingProblem`). */
function problemOf(r: SettingRow, o: RowOpts, next: unknown): string | null {
  const d = r.decl;
  if (!d) return null;
  if (isEntryList(r) && !o.control) return entryProblem(r, next) ?? settingProblem(d, next);
  if (o.control) return settingProblem(d, d.repo ? repoValue(next) : next);
  if (isStructured(r)) return settingProblem(d, next);
  if (holdsValue(r, o)) return null;
  if ((d.required || o.required) && (next === "" || next === undefined || next === null)) return "a value";
  // A number with no declared bounds is never negative.
  if (isNumber(r)) return numberProblem(next, hasBounds(d) ? d : { min: 0 });
  return settingProblem(d, next);
}

const jsonText = (v: unknown) => JSON.stringify(v ?? null, null, 2);

/** A map or a list of maps, edited as text; the text is kept only while it parses. */
function Json({ label, value, set, disabled }: { label: string; value: unknown; set: (v: unknown) => void; disabled?: boolean }) {
  const [draft, setDraft] = useState(() => jsonText(value));
  const [bad, setBad] = useState(false);
  // Discard, Undo or a refresh replaces the value: the text follows unless it already says the same.
  useEffect(() => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch {
      parsed = Symbol();
    }
    if (!same(parsed, value)) (setDraft(jsonText(value)), setBad(false));
  }, [value]);
  return (
    <>
      <textarea className="ui-input mset-json" aria-label={label} aria-invalid={bad} disabled={disabled} rows={Math.min(14, draft.split("\n").length + 1)} spellCheck={false} value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          try {
            set(JSON.parse(e.target.value));
            setBad(false);
          } catch {
            setBad(true);
          }
        }} />
      {bad && <span className="mset-bad" role="alert">That isn't valid yet; the last valid text is what Save sends.</span>}
    </>
  );
}

function Control({ r, o, value, set, disabled, invalid, agents }: { r: SettingRow; o: RowOpts; value: unknown; set: (v: unknown) => void; disabled: boolean; invalid: boolean; agents: string[] }) {
  const name = rowTitle(r);
  // A row's own control (a timezone, the channel order): its editor takes no `disabled`, so the fieldset disables every control inside it.
  if (o.control) return <fieldset className="st-ctl-set" disabled={disabled}>{o.control(value, set)}</fieldset>;
  const values = r.decl?.values ?? [];
  if (multi(r)) return <Checks options={values.map(String)} value={(Array.isArray(value) ? value : []).map(String)} onChange={set} label={name} disabled={disabled} />;
  if (isChoice(r)) {
    const options = values.filter((x) => !o.retired?.includes(String(x)) || String(x) === String(value)).map((x) => [String(x), o.labels?.[String(x)] ?? words(x)] as const);
    const pick = (x: string) => set(values.find((y) => String(y) === x));
    // Two to four choices sit side by side; more are a list.
    return values.length <= 4 ? <Segmented value={String(value)} label={name} options={options} onChange={pick} disabled={disabled} /> : <Select value={String(value)} options={options} onChange={pick} disabled={disabled} aria-label={name} />;
  }
  if (isBoolean(r)) return <Switch on={value === true} onChange={set} label={name} disabled={disabled} />;
  if (isEntryList(r)) return <EntryListEditor r={r} agents={agents} value={value} set={set} disabled={disabled} />;
  if (isStructured(r)) return <Json label={name} value={value ?? (r.decl?.type === "array" || Array.isArray(effective(r)) ? [] : {})} set={set} disabled={disabled} />;
  const numeric = isNumber(r);
  return (
    <span className="st-numfield">
      {o.prefix && <span className="st-prefix">{o.prefix}</span>}
      <Input
        value={String(value ?? "")}
        disabled={disabled}
        onChange={(e) => set(e.target.value)}
        type={r.decl?.type === "url" ? "url" : numeric ? "number" : "text"}
        inputMode={numeric ? "decimal" : undefined}
        spellCheck={false}
        aria-label={name}
        aria-invalid={invalid || undefined}
        placeholder={o.placeholder ?? r.suggestion ?? (Array.isArray(effective(r)) ? "comma, separated" : "")}
      />
      {/* An address guessed from the owner's email domain: one press fills it, and the save is still the owner's. */}
      {r.suggestion && String(value ?? "") === "" && !disabled && <button type="button" className="link-btn st-suggest" onClick={() => set(r.suggestion)}>Use {r.suggestion}</button>}
    </span>
  );
}

/** What a host-applied row says about its change. */
const hostLine = (r: SettingRow) => (r.decl?.apply === "host" ? hostWords(r) : null);

/**
 * One card of settings. `rows` are the settings it edits (a row whose `when` is unmet is left out); `advanced` rows sit under a
 * collapsed Advanced row; `lead` and `trail` are rows of their own in the same card. `reload` re-reads the rows after a save
 * or an Undo; a refetch in between replaces the rows and leaves the draft, and its bases, alone.
 */
export function SettingsCard({ rows, advanced = [], opts = {}, agents = [], lead, trail, reload }: { rows: SettingRow[]; advanced?: SettingRow[]; opts?: Record<string, RowOpts>; agents?: string[]; lead?: ReactNode; trail?: ReactNode; reload: () => unknown }) {
  // What the owner has typed or picked, by row key, as the control holds it (raw text for an input).
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  // The revision each touched row had when the owner first touched it: what Save is checked against.
  const bases = useRef<Record<string, number>>({});
  // The save, its receipt (Undo for 30 s) and a stale base's newer value are live-save's; `saved` keeps what the receipt says.
  // The reload that follows a save is waited for at most 8 s: a stalled read leaves the card usable, with the receipt's Undo.
  const settle = useCallback(() => Promise.race([Promise.resolve(reload()), new Promise((r) => setTimeout(r, 8_000))]), [reload]);
  const live = useLiveSave(settle);
  const [settling, setSettling] = useState(false);
  const busy = live.busy || settling;
  const c = live.conflict;
  const stale = c?.subject ? { subject: c.subject, value: c.value, rev: c.rev ?? 0 } : null;
  const error = stale ? "" : live.error;
  const [saved, setSaved] = useState<string[]>([]);

  const optsOf = (r: SettingRow) => opts[r.key.replace(/^setting:/, "")] ?? opts[r.key] ?? {};
  const shown = rows.filter((r) => r.active !== false);
  const shownAdvanced = advanced.filter((r) => r.active !== false);
  const valueOf = (r: SettingRow) => (r.key in draft ? draft[r.key] : holdsValue(r, optsOf(r)) ? effective(r) : textOf(effective(r)));
  const set = (r: SettingRow, v: unknown) => {
    bases.current[r.key] ??= r.rev;
    setDraft((d) => ({ ...d, [r.key]: v }));
    if (!stale) live.clear();
  };
  // Only a row the owner touched is a change, and only while it differs from what the row holds now.
  const edits = [...shown, ...shownAdvanced]
    .filter((r) => r.key in draft && optsOf(r).readonly === undefined)
    .map((r) => ({ r, next: typed(r, optsOf(r), draft[r.key]) }))
    .filter(({ r, next }) => !same(next, effective(r)));
  const problems = new Map(edits.flatMap(({ r, next }) => { const p = problemOf(r, optsOf(r), next); return p ? [[r.key, p] as const] : []; }));
  const line = (r: SettingRow, next: unknown) => `${rowTitle(r)}: ${valueText(effective(r), r.decl?.values, optsOf(r).labels)} → ${valueText(next, r.decl?.values, optsOf(r).labels)}`;

  const drop = (keys: string[]) => {
    setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k))));
    for (const k of keys) delete bases.current[k];
  };
  async function save() {
    const lines = edits.map(({ r, next }) => line(r, next));
    const changes: Change[] = edits.map(({ r, next }) => ({ subject: r.subject, value: next, base: bases.current[r.key] ?? r.rev }));
    // Locked until the reload inside the save has landed: an edit made meanwhile would be cleared with the saved draft.
    setSettling(true);
    try {
      if (await live.save(changes)) (drop(edits.map(({ r }) => r.key)), setSaved(lines));
    } finally {
      setSettling(false);
    }
  }
  const useTheirs = () => {
    if (!stale) return;
    drop([stale.subject]);
    live.clear();
  };
  const keepMine = () => {
    if (!stale) return;
    bases.current[stale.subject] = stale.rev;
    live.clear();
    void save();
  };

  const locked = busy;
  const theirs = stale ? [...shown, ...shownAdvanced].find((r) => r.key === stale.subject) : undefined;
  const row = (r: SettingRow) => {
    const o = optsOf(r);
    const host = hostLine(r);
    const note = problems.has(r.key) ? `Needs ${problems.get(r.key)}.` : undefined;
    const edited = edits.some((e) => e.r.key === r.key) && !problems.has(r.key);
    const help = o.sub ?? firstSentence(r.decl?.doc);
    if (o.readonly !== undefined)
      return (
        <div key={r.key} className="st-set-wrap" title={r.decl?.doc}>
          <FieldRow title={rowTitle(r)} help={help}>
            <span className="st-readonly">{o.readonly}</span>
          </FieldRow>
        </div>
      );
    return (
      <div key={r.key} className={`st-set-wrap${edited ? " edited" : ""}${isEntryList(r) || isStructured(r) || o.wide ? " st-set-list" : ""}`} title={r.decl?.doc}>
        <FieldRow
          title={rowTitle(r)}
          help={
            <>
              {help}
              {o.below}
              {note && <span className="st-set-note bad">{note}</span>}
              {stale?.subject === r.key && <span className="st-set-note" role="status">Changed elsewhere: {theirsText(stale.value, r.decl?.values, o.labels)}.</span>}
              {host && <span className={`st-set-note${r.host === "failed" ? " bad" : ""}`} role="status">{host}</span>}
            </>
          }
        >
          <Control r={r} o={o} value={valueOf(r)} set={(v) => set(r, v)} disabled={locked} invalid={problems.has(r.key)} agents={agents} />
        </FieldRow>
      </div>
    );
  };

  return (
    <div className="st-card-wrap">
      <section className="st-card">
        {lead}
        {shown.map(row)}
        {!shown.length && !lead && !trail && !shownAdvanced.length && <p className="st-empty">Nothing to set.</p>}
        {shownAdvanced.length > 0 && (
          <div className="st-advanced">
            <Disclosure summary="Advanced">{shownAdvanced.map(row)}</Disclosure>
          </div>
        )}
        {trail}
      </section>
      {edits.length > 0 && (
        <div className="st-bar" role="region" aria-label="Unsaved changes">
          <div className="st-bar-text">
            <b>{stale ? "Changed elsewhere" : edits.length === 1 ? "1 change" : `${edits.length} changes`}</b>
            <span>{edits.map(({ r, next }) => line(r, next)).join("; ")}</span>
            {error && <span className="st-bar-error" role="alert">{error}</span>}
          </div>
          <div className="st-bar-actions">
            {stale ? (
              <>
                <Button variant="quiet" onClick={keepMine} disabled={busy || problems.size > 0}>Keep mine</Button>
                <Button variant="primary" onClick={useTheirs} disabled={busy}>{stale.value && typeof stale.value === "object" ? "Use theirs" : `Use ${valueText(stale.value, theirs?.decl?.values, theirs ? optsOf(theirs).labels : undefined)}`}</Button>
              </>
            ) : (
              <>
                <Button variant="quiet" onClick={() => (drop(Object.keys(draft)), live.clear())} /* every draft, also one edited back to its value: its old base must not mask a later change */ disabled={busy}>Discard</Button>
                <Button variant="primary" onClick={() => void save()} disabled={busy || problems.size > 0}>{busy ? "Saving…" : "Save"}</Button>
              </>
            )}
          </div>
        </div>
      )}
      {edits.length === 0 && live.receipt && (
        <div className="st-bar st-receipt" role="status">
          <div className="st-bar-text">
            <b>Saved</b>
            <span>{saved.join("; ")}</span>
            {error && <span className="st-bar-error" role="alert">{error}</span>}
          </div>
          <div className="st-bar-actions">
            <Button variant="quiet" onClick={() => void live.undo()} disabled={busy}>Undo</Button>
          </div>
        </div>
      )}
      {edits.length === 0 && !live.receipt && error && <p className="st-error" role="alert">{error}</p>}
    </div>
  );
}

/** The cards' rows of one page, picked by key in the order the page lists them. */
export const pick = (rows: SettingRow[], keys: readonly string[]) => keys.flatMap((k) => rows.filter((r) => r.key === `setting:${k}`));

/** Recent revisions of this page's settings, newest first; Undo on the newest. */
export function History({ rows, revisions, reload }: { rows: SettingRow[]; revisions: { id: string; at: string; by: { name: string }; undoes: string | null; changes: { subject: string; before: unknown; after: unknown }[] }[]; reload: () => unknown }) {
  const keys = useMemo(() => new Set(rows.map((r) => r.key)), [rows]);
  const mine = revisions.filter((r) => r.changes.some((c) => keys.has(c.subject))).slice(0, 8);
  const [error, setError] = useState("");
  if (!mine.length) return null;
  const titleOf = (subject: string) => { const r = rows.find((x) => x.key === subject); return r ? rowTitle(r) : subject.replace(/^setting:/, ""); };
  const undo = async (id: string) => {
    try {
      await settingsApi.undo(id);
      setError("");
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };
  const newest = mine.find((r) => r.undoes === null);
  return (
    <Disclosure summary="History">
      <ul className="st-history">
        {mine.map((rev) => (
          <li key={rev.id}>
            <span className="st-history-when">{when(rev.at)} · {rev.by.name}{rev.undoes ? " · undo" : ""}</span>
            {/* Every subject of the revision: Undo reverts all of them, also one saved from another page. */}
            <span className="st-history-what">{rev.changes.map((c) => `${titleOf(c.subject)}: ${valueText(c.before)} → ${valueText(c.after)}`).join("; ")}</span>
            {rev === newest && <Button variant="quiet" size="sm" onClick={() => void undo(rev.id)}>Undo</Button>}
          </li>
        ))}
      </ul>
      {error && <p className="st-error" role="alert">{error}</p>}
    </Disclosure>
  );
}
