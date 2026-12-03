// One card of settings on one page: a row per setting (title, one-line help, its control flush right), one local draft, and
// one Save/Discard bar that files every change as a single settings change. Used by the general Settings pages and by a
// module's Settings tab, so a setting is edited the same way everywhere. Saving files the change (the owner's own save is
// his approval, docs/design/settings-changes.md); the card then follows it until it is live and starts over from the result.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasBounds, numberProblem } from "@aidenhq/sdk/number-setting";
import { urlSettingProblem } from "@aidenhq/sdk/url-setting";
import { isNumberSetting, parseInput, settingSummary, settingTitle } from "./settings-format";
import { ChangeProgress, IN_FLIGHT, useChanges } from "./settings-ui";
import type { SettingChange, SettingRow } from "./types";
import { Button, Checks, Disclosure, FieldRow, Input, Segmented, Select } from "./ui";

/** How one row differs from its declaration: its words, its control, a unit. */
export interface RowOpts {
  /** The control takes the row's full width under its words (a list). */
  wide?: boolean;
  /** Replaces the first sentence of the setting's comment. */
  sub?: ReactNode;
  /** Words for a choice's stored values ("tier0" is "Tier 0"). */
  labels?: Record<string, string>;
  prefix?: string;
  placeholder?: string;
  /** The value may not be empty (beyond the setting's own `required`). */
  required?: boolean;
  /** A number's allowed range. */
  min?: number;
  max?: number;
  /** A control of its own: the draft value, and how to change it. */
  control?: (value: unknown, set: (v: unknown) => void) => ReactNode;
  /** A row that is information, not a setting: its value is shown and never filed (the owner's sign-in email). */
  readonly?: ReactNode;
}

const words = (v: unknown) => String(v).replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());
/** The first sentence of a setting's comment, for the one-line help (the whole comment is its hover). */
const firstSentence = (doc?: string) => {
  const t = (doc ?? "").replace(/\s+/g, " ").trim();
  const m = /^(.{20,160}?[.:;])(\s|$)/.exec(t);
  return m ? m[1]!.replace(/[:;]$/, ".") : t.length > 160 ? `${t.slice(0, 157)}…` : t;
};

const effective = (s: SettingRow) => s.value ?? s.default;
const textOf = (v: unknown) => (Array.isArray(v) ? v.join(", ") : v === null || v === undefined ? "" : String(v));
const multi = (s: SettingRow) => Array.isArray(effective(s)) && Boolean(s.values?.length);
const isChoice = (s: SettingRow) => Boolean(s.values?.length) && !multi(s);
/** A map, or a list of maps (maintainer_repos, ship, code_review): a feature page edits it, never a row of text. */
export const isStructured = (s: SettingRow) => {
  const v = effective(s);
  return Boolean(v) && typeof v === "object" && (!Array.isArray(v) || v.some((x) => x && typeof x === "object"));
};
/** A list of entries (google_agent_addresses, slack_agent_apps): one row per entry, the board edits it. */
const isEntryList = (s: SettingRow) => Boolean(s.editable && s.entry) && Array.isArray(effective(s));

/** Whether the draft holds the value itself (a choice, several, a control of its own) rather than the text of an input. */
const holdsValue = (s: SettingRow, o: RowOpts) => isChoice(s) || multi(s) || isEntryList(s) || Boolean(o.control);
/** The value a row sends: a held value as it is, text parsed back to the setting's type. */
const typed = (s: SettingRow, o: RowOpts, draft: unknown): unknown => {
  if (holdsValue(s, o)) return draft;
  const text = String(draft ?? "");
  // An emptied number is no number (Number("") is 0): it stays a problem until the owner types one.
  return isNumberSetting(s) && !text.trim() ? NaN : parseInput(s, text);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");

type Entry = Record<string, unknown>;
/** A list setting's entries as objects, each with the keys it holds (a plain value gets the entry field's). */
const entriesOf = (s: SettingRow, v: unknown): Entry[] =>
  (Array.isArray(v) ? v : []).map((x) => (x && typeof x === "object" && !Array.isArray(x) ? { ...(x as Entry) } : { [s.entry!]: x }));
/** The entry field's value, as the pattern is checked (the compiler checks it the same way). */
const entryValue = (s: SettingRow, e: Entry) => e[s.entry!];
/** Whether a value is an address the mail feed keeps (modules/google .../reach.ts isEmail): the setting's pattern is looser, so an
 *  apostrophe here would look saved and be dropped, and mail would never reach the agent. */
const feedAddress = (v: unknown, s: SettingRow) => s.entry !== "address" || (typeof v === "string" && v.length <= 320 && !/[']/.test(v));
/** A list's fields, whether or not it has any entry yet: its entry field, and `agent` unless that is the entry field (an agent's own values). */
const entryFields = (s: SettingRow) => (s.entry === "agent" ? ["agent"] : [s.entry!, "agent"]);
/** A list entry's fields: the entry field must be there and match `pattern`, its agent named; any other key is kept as it is, and an address appears once. */
function entryProblem(s: SettingRow, v: unknown): string | null {
  const entries = entriesOf(s, v);
  const bad = entries.find((e) => {
    const x = entryValue(s, e);
    return (s.pattern !== undefined && (x === undefined || x === "" || !new RegExp(s.pattern).test(String(x)))) || !feedAddress(x, s) || (entryFields(s).includes("agent") && !e.agent);
  });
  if (bad) return s.pattern ? `a value like ${s.pattern} and an agent for each entry` : "a value and an agent for each entry";
  // The service keeps one entry per value (its first), so a second would look set up and never get its mail.
  const seen = new Set<string>();
  const twice = entries.find((e) => {
    const key = String(entryValue(s, e)).toLowerCase();
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  });
  return twice ? "a different value for each entry" : null;
}

/** One field of an entry: the agent picker (the board's agents, plus an unlisted key) for `agent`, else text. */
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

/**
 * A list of entries: one row per entry, each of its fields (the ones it holds, else the entry field and an `agent` one when the
 * setting's other entries hold one), and Remove; then Add. A key the editor does not know is kept as it is on save.
 */
function EntryListEditor({ s, agents, value, set, disabled }: { s: SettingRow; agents: string[]; value: unknown; set: (v: unknown) => void; disabled: boolean }) {
  const entries = entriesOf(s, value);
  const name = settingTitle(s);
  const fields = entryFields(s);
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

function problemOf(s: SettingRow, o: RowOpts, next: unknown): string | null {
  if (isEntryList(s)) return entryProblem(s, next);
  if (holdsValue(s, o)) return null;
  if (s.type === "url") return next === "" ? null : urlSettingProblem(next, s.host);
  if (isNumberSetting(s)) {
    // The setting's own declared range (min, max, whole, exclusiveMin) unless the row overrides it (a card's own bound): the
    // rule is the compiler's (src/number-setting.ts), so a value the card lets through never fails the apply.
    const bounds = o.min !== undefined || o.max !== undefined ? { min: o.min, max: o.max } : hasBounds(s) ? s : { min: 0 };
    return numberProblem(next, bounds);
  }
  const bad = [next].flat().find((x) => s.pattern && typeof x === "string" && x !== "" && !new RegExp(s.pattern).test(x));
  if (bad !== undefined) return `a value like ${s.pattern}`;
  if ((s.required || o.required) && (next === "" || next === undefined)) return "a value";
  return null;
}

function Control({ s, o, value, set, disabled, invalid, agents }: { s: SettingRow; o: RowOpts; value: unknown; set: (v: unknown) => void; disabled: boolean; invalid: boolean; agents: string[] }) {
  const name = settingTitle(s);
  // A row's own control (a timezone, the channel order): its editor takes no `disabled`, so the fieldset disables every
  // control inside it while a save applies (and it can't be edited into a change the card would drop).
  if (o.control) return <fieldset className="st-ctl-set" disabled={disabled}>{o.control(value, set)}</fieldset>;
  const values = (s.values ?? []).map(String);
  if (multi(s)) return <Checks options={values} value={(value as unknown[]).map(String)} onChange={set} label={name} disabled={disabled} />;
  if (isChoice(s)) {
    const options = values.map((x) => [x, o.labels?.[x] ?? words(x)] as const);
    const pick = (x: string) => set((s.values ?? []).find((y) => String(y) === x));
    return values.length <= 4 ? <Segmented value={String(value)} label={name} options={options} onChange={pick} disabled={disabled} /> : <Select value={String(value)} options={options} onChange={pick} disabled={disabled} aria-label={name} />;
  }
  if (isEntryList(s)) return <EntryListEditor s={s} agents={agents} value={value} set={set} disabled={disabled} />;
  if (isStructured(s)) return <span className="st-readonly" title="A map: its feature page edits it, or ask Aiden.">{settingSummary(effective(s))}</span>;
  const numeric = isNumberSetting(s);
  return (
    <span className="st-numfield">
      {o.prefix && <span className="st-prefix">{o.prefix}</span>}
      <Input
        value={String(value ?? "")}
        disabled={disabled}
        onChange={(e) => set(e.target.value)}
        type={s.type === "url" ? "url" : numeric ? "number" : "text"}
        inputMode={numeric ? "decimal" : undefined}
        spellCheck={false}
        aria-label={name}
        aria-invalid={invalid || undefined}
        placeholder={o.placeholder ?? (Array.isArray(effective(s)) ? "comma, separated" : "")}
      />
    </span>
  );
}

/**
 * One card of settings. `rows` are the settings it edits (a row hidden by its `when` is left out); `all` lets a row's `when` read
 * a setting on another card. `lead` and `trail` are FieldRows of their own (a browser's permission, a pointer) in the same card;
 * `advanced` are rows kept under a collapsed Advanced row. `reload` re-reads the rows once a saved change is live.
 */
export function SettingsCard({ rows, advanced = [], all, opts = {}, agents = [], lead, trail, reload }: { rows: SettingRow[]; advanced?: SettingRow[]; all?: SettingRow[]; opts?: Record<string, RowOpts>; agents?: string[]; lead?: ReactNode; trail?: ReactNode; reload?: () => void }) {
  const { changes, file, toast } = useChanges();
  // What the owner has typed or picked, by key, as the control holds it (raw text for an input).
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const task = useRef<string | null>(null);
  const [error, setError] = useState("");
  const mine = useMemo(() => [...rows, ...advanced], [rows, advanced]);
  // What the server now has changed (an apply landed): start over from it.
  const sig = JSON.stringify(mine.map((r) => [r.key, r.value]));
  useEffect(() => (setDraft({}), setSent(null), setError("")), [sig]);

  const keys = useMemo(() => new Set(mine.map((r) => r.key)), [mine]);
  const filed = changes.find((f) => f.items.some((c) => c.kind === "setting" && keys.has(c.key)) && (IN_FLIGHT.includes(f.stage) || (["failed", "rejected", "closed"].includes(f.stage) && Date.now() - Date.parse(f.createdAt) < 15 * 60_000)));
  const busy = Boolean(filed && IN_FLIGHT.includes(filed.stage));
  // A change touching this card's settings went live: the rows are read again, whatever filed it and whether or not this card
  // saw it under way (the card was unmounted when it applied, or another tab filed it). The server's answer is the truth; a
  // change this card filed clears its own draft, a fresh read of the same values leaves another's alone.
  const appliedSig = useMemo(
    () => changes.filter((f) => f.stage === "applied" && f.items.some((c) => c.kind === "setting" && keys.has(c.key))).map((f) => f.identifier).join(","),
    [changes, keys],
  );
  const live = useRef<string | null>(null);
  useEffect(() => {
    if (live.current === appliedSig) return;
    live.current = appliedSig;
    if (!appliedSig) return;
    if (task.current && appliedSig.split(",").includes(task.current)) task.current = null;
    reload?.();
  }, [appliedSig, reload]);

  const optsOf = (s: SettingRow) => opts[s.key] ?? {};
  const valueOf = (s: SettingRow) => (s.key in draft ? draft[s.key] : holdsValue(s, optsOf(s)) ? effective(s) : textOf(effective(s)));
  const entryDraft = (s: SettingRow) => (s.key in draft ? draft[s.key] : entriesOf(s, effective(s)));
  const settled = (k: string) => { const s = (all ?? mine).find((x) => x.key === k); return s ? String(typed(s, optsOf(s), valueOf(s))) : ""; };
  const visible = (s: SettingRow) => Object.entries(s.when ?? {}).every(([k, v]) => settled(k) === String(v));
  const shownRows = rows.filter(visible);
  const shownAdvanced = advanced.filter(visible);
  // Only a row the owner touched is a change, and only while it differs from the live value.
  const edits = [...shownRows, ...shownAdvanced].filter((s) => s.key in draft && (!isStructured(s) || isEntryList(s)) && optsOf(s).readonly === undefined).map((s) => ({ s, next: typed(s, optsOf(s), draft[s.key]) })).filter(({ s, next }) => !same(next, effective(s)));
  const problems = new Map(edits.flatMap(({ s, next }) => { const p = problemOf(s, optsOf(s), next); return p ? [[s.key, p] as const] : []; }));
  const set = (s: SettingRow, v: unknown) => (setDraft((d) => ({ ...d, [s.key]: v })), setSent(null), setError(""));
  // Saved and under way (or just filed): the card's own progress says so, and the bar steps aside until it lands or fails.
  const waiting = busy || (sent !== null && sent === JSON.stringify(draft) && !(filed && !IN_FLIGHT.includes(filed.stage)));
  // Every control locks from the moment Save is pressed until the filed change is live (or refused): an edit made while the
  // apply is under way is one the bar is hidden for and the reload would drop, so it is never offered (an edit discarded while a
  // save applies). A custom control is locked too, through the fieldset around it.
  const locked = saving || waiting;
  async function save() {
    setSaving(true);
    setError("");
    try {
      const items: SettingChange[] = edits.map(({ s, next }) => ({ kind: "setting", key: s.key, value: next }));
      const id = await file(items);
      task.current = id;
      setSent(JSON.stringify(draft));
      toast(`Saved as ${id}: it goes live in a moment.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  const row = (s: SettingRow) => {
    const o = optsOf(s);
    const drift = s.live !== undefined && s.known && s.value !== null && s.live !== String(s.value);
    const note = problems.has(s.key) ? `Needs ${problems.get(s.key)}.` : drift ? `Running as ${s.live}: the last apply may not have finished.` : undefined;
    const edited = edits.some((e) => e.s.key === s.key) && !problems.has(s.key);
    if (o.readonly !== undefined)
      return (
        <div key={s.key} className="st-set-wrap" title={s.doc}>
          <FieldRow title={settingTitle(s)} help={o.sub ?? firstSentence(s.doc)}>
            <span className="st-readonly">{o.readonly}</span>
          </FieldRow>
        </div>
      );
    return (
      <div key={s.key} className={`st-set-wrap${edited ? " edited" : ""}${isEntryList(s) || o.wide ? " st-set-list" : ""}`} title={s.doc}>
        <FieldRow title={settingTitle(s)} help={<>{o.sub ?? firstSentence(s.doc)}{note && <span className={`st-set-note${problems.has(s.key) ? " bad" : ""}`}>{note}</span>}</>}>
          <Control s={s} o={o} value={isEntryList(s) ? entryDraft(s) : valueOf(s)} set={(v) => set(s, v)} disabled={locked} invalid={problems.has(s.key)} agents={agents} />
        </FieldRow>
      </div>
    );
  };
  return (
    <div className="st-card-wrap">
      {filed && <ChangeProgress f={filed} />}
      <section className="st-card">
        {lead}
        {shownRows.map(row)}
        {!shownRows.length && !lead && !trail && !shownAdvanced.length && <p className="st-empty">Nothing to set.</p>}
        {shownAdvanced.length > 0 && (
          <div className="st-advanced">
            <Disclosure summary="Advanced">{shownAdvanced.map(row)}</Disclosure>
          </div>
        )}
        {trail}
      </section>
      {edits.length > 0 && !waiting && (
        <div className="st-bar" role="region" aria-label="Unsaved changes">
          <div className="st-bar-text">
            <b>{edits.length === 1 ? "1 change" : `${edits.length} changes`}</b>
            <span>{edits.map(({ s, next }) => `${settingTitle(s)}: ${settingSummary(effective(s), s.values)} → ${settingSummary(next, s.values)}`).join("; ")}</span>
            {error && <span className="st-bar-error" role="alert">{error}</span>}
          </div>
          <div className="st-bar-actions">
            <Button variant="quiet" onClick={() => setDraft({})} disabled={saving}>Discard</Button>
            <Button variant="primary" onClick={() => void save()} disabled={saving || problems.size > 0}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
