// A module's Settings tab: the settings it declares (`GET /api/settings?scope=<module>`), each as the control its declaration asks
// for, one local draft and one Save bar. Save files one revision with every touched setting on the revision the page showed;
// the receipt then offers Undo, and a save that lost to another change says what the value is now.
import { useCallback, useEffect, useMemo, useState } from "react";
import { SignInRequired } from "./kernel";
import { settingsApi, type SettingRow, type SettingsRead } from "./kernel-settings";
import { SavedReceipt, useLiveSave } from "./live-save";
import { hostWords } from "./settings-format";
import { SkeletonLines } from "./Skeleton";
import { Button, EmptyState, Input, Segmented, Select, Switch } from "./ui";

const effective = (r: SettingRow) => r.value ?? r.default;
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const shown = (v: unknown) => (v === null || v === undefined || v === "" ? "nothing" : typeof v === "string" ? v : JSON.stringify(v));
const firstSentence = (doc?: string) => (doc ?? "").replace(/\s+/g, " ").trim().split(/(?<=[.;:])\s/)[0] ?? "";

type Decl = NonNullable<SettingRow["decl"]>;
/** The declared type, or the one the default (or a number range) implies: the kernel's settings/decide.ts typeOf, so the control
 * sends what the kernel checks. */
function typeOf(d: Decl, fallback: unknown): NonNullable<Decl["type"]> {
  const def = (d as { default?: unknown }).default ?? fallback;
  if (d.type) return d.type;
  if (Array.isArray(def)) return "array";
  if (typeof def === "boolean") return "boolean";
  if (typeof def === "number" || d.min !== undefined || d.max !== undefined || d.whole || d.exclusiveMin) return "number";
  if (def !== null && typeof def === "object") return "object";
  return "string";
}

/** What is wrong with a draft value against its declaration, or null: checked before Save, so a refusal is the rare case. */
function settingProblem(r: SettingRow, v: unknown): string | null {
  const d = r.decl;
  if (!d) return null;
  if (d.type === "number") {
    if (typeof v !== "number" || Number.isNaN(v)) return "Enter a number.";
    if (d.whole && !Number.isInteger(v)) return "Use a whole number.";
    if (d.min !== undefined && (d.exclusiveMin ? v <= d.min : v < d.min)) return `Must be ${d.exclusiveMin ? "above" : "at least"} ${d.min}.`;
    if (d.max !== undefined && v > d.max) return `Must be at most ${d.max}.`;
  }
  if (d.type === "url" && typeof v === "string" && v) {
    const u = URL.canParse(v) ? new URL(v) : null;
    if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) return "Enter a full web address.";
    if (d.host && u.hostname !== d.host && !u.hostname.endsWith(`.${d.host}`)) return `The address must be on ${d.host}.`;
  }
  if (d.type === "string" && d.pattern && typeof v === "string" && v && !new RegExp(d.pattern).test(v)) return "That isn't in the form this setting takes.";
  if (d.required && (v === "" || v === null || v === undefined)) return "This setting needs a value.";
  return null;
}

function Control({ r, value, set, problem }: { r: SettingRow; value: unknown; set: (v: unknown) => void; problem: string | null }) {
  const d = r.decl!;
  const label = d.title;
  if (d.values?.length && d.values.length <= 4 && !Array.isArray(value)) return <Segmented label={label} value={String(value)} onChange={(v) => set(d.values!.find((x) => String(x) === v) ?? v)} options={d.values.map((x) => [String(x), String(x)] as const)} />;
  if (d.values?.length) return <Select aria-label={label} value={String(value)} options={d.values.map((x) => [String(x), String(x)] as const)} onChange={(v) => set(d.values!.find((x) => String(x) === v) ?? v)} />;
  if (d.type === "boolean") return <Switch on={value === true} label={label} onChange={set} />;
  if (d.type === "number")
    return <Input type="number" aria-label={label} aria-invalid={!!problem} value={typeof value === "number" && !Number.isNaN(value) ? value : ""} min={d.min} max={d.max} step={d.whole ? 1 : "any"} onChange={(e) => set(e.target.value === "" ? NaN : Number(e.target.value))} />;
  if (d.type === "array" && d.entry && (Array.isArray(value) ? value : []).every((x) => typeof x === "string")) return <EntryList label={label} entry={d.entry} items={(Array.isArray(value) ? value : []) as string[]} set={set} />;
  if (d.type === "object" || d.type === "array") return <Json label={label} value={value} set={set} />;
  return <Input type={d.type === "url" ? "url" : "text"} aria-label={label} aria-invalid={!!problem} value={typeof value === "string" ? value : value == null ? "" : String(value)} placeholder={d.host ? `https://${d.host}/…` : undefined} onChange={(e) => set(e.target.value)} />;
}

function EntryList({ label, entry, items, set }: { label: string; entry: string; items: string[]; set: (v: unknown) => void }) {
  return (
    <div className="mset-list">
      {items.map((x, i) => (
        <div key={i} className="mset-entry">
          <Input aria-label={`${label}: ${entry} ${i + 1}`} value={x} onChange={(e) => set(items.map((y, j) => (j === i ? e.target.value : y)))} />
          <Button size="sm" variant="quiet" onClick={() => set(items.filter((_, j) => j !== i))}>Remove</Button>
        </div>
      ))}
      <Button size="sm" onClick={() => set([...items, ""])}>Add {entry}</Button>
    </div>
  );
}

/** An object or a list of objects: edited as text on this page, which checks it parses before it is kept. */
function Json({ label, value, set }: { label: string; value: unknown; set: (v: unknown) => void }) {
  const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
  const [bad, setBad] = useState(false);
  // Discard, Undo or a refresh replaces the value: the text follows unless it already says the same.
  useEffect(() => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = Symbol();
    }
    if (!same(parsed, value)) (setText(JSON.stringify(value ?? null, null, 2)), setBad(false));
  }, [value]);
  return (
    <>
      <textarea className="ui-input mset-json" aria-label={label} aria-invalid={bad} rows={Math.min(14, text.split("\n").length + 1)} spellCheck={false} value={text}
        onChange={(e) => {
          setText(e.target.value);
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

export function ModuleSettings({ scope, onSignIn }: { scope: string; onSignIn: () => void }) {
  const [data, setData] = useState<SettingsRead | null>(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const load = useCallback(
    () => settingsApi.read(scope).then((r) => (setData(r), setError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))),
    [scope, onSignIn],
  );
  const live = useLiveSave(load, onSignIn);
  useEffect(() => void load(), [load]);
  const rows = useMemo(() => (data?.rows ?? []).filter((r) => r.decl && r.active && !r.decl.install).map((r) => ({ ...r, decl: { ...r.decl!, type: typeOf(r.decl!, r.default) } })), [data]);
  if (error && !data) return <EmptyState><strong>Couldn't load the settings.</strong> {error}</EmptyState>;
  if (!data) return <SkeletonLines lines={3} />;
  if (!rows.length) return <EmptyState><strong>Nothing to set.</strong> It works as it is; it has no settings of its own.</EmptyState>;
  const valueOf = (r: SettingRow) => (r.key in draft ? draft[r.key] : effective(r));
  const touched = rows.filter((r) => r.key in draft && !same(draft[r.key], effective(r)));
  const problems = new Map(touched.map((r) => [r.key, settingProblem(r, draft[r.key])]));
  const blocked = [...problems.values()].some(Boolean);
  const save = async () => {
    // Number fields hold NaN while empty: settingProblem names it, so only valid drafts reach here.
    if (await live.save(touched.map((r) => ({ subject: r.subject, value: draft[r.key], base: r.rev })))) setDraft({});
  };
  // "Use theirs" takes the value that landed; "Keep mine" saves the draft again on the revision it lost to.
  const useTheirs = () => (setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== live.conflict?.subject))), live.clear());
  const keepMine = async () => {
    const lost = live.conflict;
    live.clear();
    if (!lost) return;
    // Only the setting the owner saw lose moves, and only to the revision shown in the conflict: a newer change, or another
    // setting that also changed elsewhere, is refused and shown again.
    if (await live.save(touched.map((r) => ({ subject: r.subject, value: draft[r.key], base: r.key === lost.subject ? lost.rev ?? r.rev : r.rev })))) setDraft({});
  };
  return (
    <div className="mset" role="group" aria-label="Settings">
      {rows.map((r) => {
        const d = r.decl!;
        const problem = problems.get(r.key) ?? null;
        const wide = d.type === "object" || d.type === "array";
        return (
          // Locked while a save is under way: the save sends the draft it started with and then clears it.
          <div key={r.key} className={`mset-row${wide ? " wide" : ""}`} inert={live.busy}>
            <div className="mset-words">
              <b>{d.title}</b>
              <span title={d.doc}>{firstSentence(d.doc)}</span>
              {problem && <span className="mset-bad" role="alert">{problem}</span>}
              {hostWords(r) && <span className={r.host === "failed" ? "mset-bad" : "mset-host"} role="status">{hostWords(r)}</span>}
            </div>
            <div className="mset-control"><Control r={r} value={valueOf(r)} set={(v) => setDraft((x) => ({ ...x, [r.key]: v }))} problem={problem} /></div>
          </div>
        );
      })}
      {live.conflict ? (
        <div className="mset-bar" role="alert">
          <span>Changed elsewhere: {shown(live.conflict.value)}</span>
          <Button variant="primary" onClick={useTheirs}>Use {shown(live.conflict.value)}</Button>
          <Button onClick={() => void keepMine()}>Keep mine</Button>
        </div>
      ) : touched.length ? (
        <div className="mset-bar">
          <span>{touched.length === 1 ? "1 change" : `${touched.length} changes`}</span>
          {live.error && <span className="mset-bad" role="alert">{live.error}</span>}
          <Button variant="quiet" onClick={() => setDraft({})} disabled={live.busy}>Discard</Button>
          <Button variant="primary" onClick={() => void save()} disabled={live.busy || blocked}>{live.busy ? "Saving…" : "Save"}</Button>
        </div>
      ) : live.receipt || live.error ? (
        <div className="mset-bar quiet"><SavedReceipt live={live} /></div>
      ) : null}
    </div>
  );
}
