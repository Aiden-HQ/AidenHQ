// A module's Settings tab: the settings it declares (`GET /api/settings?scope=<module>`) on the same card Settings uses (draft, one
// Save bar, Undo, "Changed elsewhere"). A map or list of maps, which the card shows read-only, is edited here as JSON.
import { useEffect, useMemo, useState } from "react";
import type { SettingRow } from "./kernel-settings";
import { SettingsCard, type RowOpts } from "./SettingsForm";
import { effective } from "./settings-format";
import { useSettingsRead } from "./settings-ui";
import { SkeletonLines } from "./Skeleton";
import { EmptyState } from "./ui";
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

/** A row the card would show read-only: its map or list of maps. */
const isMap = (r: SettingRow) => {
  const v = effective(r);
  return r.decl?.type === "object" || (v !== null && typeof v === "object" && (!Array.isArray(v) || v.some((x) => x && typeof x === "object")));
};

export function ModuleSettings({ scope, onSignIn }: { scope: string; onSignIn: () => void }) {
  const { data, error, reload } = useSettingsRead(scope, onSignIn);
  const rows = useMemo(() => (data?.rows ?? []).filter((r) => r.decl && r.active && !r.decl.install), [data]);
  const opts = useMemo(
    () => Object.fromEntries(rows.filter(isMap).map((r) => [r.key, { wide: true, control: (v, set) => <Json label={r.decl!.title} value={v} set={set} /> } satisfies RowOpts])),
    [rows],
  );
  if (error && !data) return <EmptyState><strong>Couldn't load the settings.</strong> {error}</EmptyState>;
  if (!data) return <SkeletonLines lines={3} />;
  if (!rows.length) return <EmptyState><strong>Nothing to set.</strong> It works as it is; it has no settings of its own.</EmptyState>;
  return <SettingsCard rows={rows} opts={opts} reload={reload} onSignIn={onSignIn} />;
}
