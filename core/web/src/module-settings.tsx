// A module's Settings tab: the settings it declares (`GET /api/settings?scope=<module>`) on the same card Settings uses (draft, one
// Save bar, Undo, "Changed elsewhere"). A map or list of maps, which the card shows read-only, is edited here as JSON.
import { useEffect, useMemo, useState } from "react";
import type { SettingRow } from "./kernel-settings";
import { SettingsCard, type RowOpts } from "./SettingsForm";
import { effective } from "./settings-format";
import { useSettingsRead } from "./settings-ui";
import { SkeletonLines } from "./Skeleton";
import { Button, EmptyState, Input } from "./ui";
import "./settings.css";

const text = (v: unknown) => JSON.stringify(v ?? null, null, 2);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** An object or a list of objects: edited as text on this page, which checks it parses before it is kept. */
function Json({ label, value, set }: { label: string; value: unknown; set: (v: unknown) => void }) {
  const [draft, setDraft] = useState(() => text(value));
  const [bad, setBad] = useState(false);
  // Discard, Undo or a refresh replaces the value: the text follows unless it already says the same.
  useEffect(() => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch {
      parsed = Symbol();
    }
    if (!same(parsed, value)) (setDraft(text(value)), setBad(false));
  }, [value]);
  return (
    <>
      <textarea className="ui-input mset-json" aria-label={label} aria-invalid={bad} rows={Math.min(14, draft.split("\n").length + 1)} spellCheck={false} value={draft}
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

/** A list of text items: one field each, Remove, then Add. */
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

/** How the card can't edit a row, by its declared type (or the one its value implies): a list of text as items, a map or a list of maps
 * as JSON. Undefined for every other row, which the card edits itself. */
function kindOf(r: SettingRow): "items" | "json" | undefined {
  const d = r.decl!;
  const v = effective(r);
  const list = d.type === "array" || Array.isArray(v);
  if (!list && d.type !== "object" && !(v !== null && typeof v === "object")) return undefined;
  if (list && d.values?.length) return undefined;
  return list && d.entry && (Array.isArray(v) ? v : []).every((x) => typeof x === "string") ? "items" : "json";
}

function editorFor(r: SettingRow): RowOpts | undefined {
  const d = r.decl!;
  const v = effective(r);
  const kind = kindOf(r);
  if (kind === "items") return { wide: true, control: (x, set) => <EntryList label={d.title} entry={d.entry!} items={(Array.isArray(x) ? x : []) as string[]} set={set} /> };
  if (kind === "json") return { wide: true, control: (x, set) => <Json label={d.title} value={x ?? (Array.isArray(v) || d.type === "array" ? [] : {})} set={set} /> };
  return undefined;
}

export function ModuleSettings({ scope, onSignIn, onPages = [] }: { scope: string; onSignIn: () => void; onPages?: string[] }) {
  const { data, error, reload } = useSettingsRead(scope, onSignIn);
  const shown = useMemo(() => (data?.rows ?? []).filter((r) => r.decl && r.active && !r.decl.install), [data]);
  const rows = useMemo(() => shown.filter((r) => !(r.subject.kind === "setting" && onPages.includes(r.subject.key) && kindOf(r) === "json")), [shown, onPages.join("|")]);
  const opts = useMemo(
    () => Object.fromEntries(rows.flatMap((r) => { const o = editorFor(r); return o ? [[r.key, o] as const] : []; })),
    [rows],
  );
  if (error && !data) return <EmptyState><strong>Couldn't load the settings.</strong> {error}</EmptyState>;
  if (!data) return <SkeletonLines lines={3} />;
  if (!rows.length) return shown.length ? <EmptyState><strong>Its settings are on its own page.</strong> Open the module's page in the sidebar to change them.</EmptyState> : <EmptyState><strong>Nothing to set.</strong> It works as it is; it has no settings of its own.</EmptyState>;
  return <SettingsCard rows={rows} opts={opts} reload={reload} onSignIn={onSignIn} />;
}
