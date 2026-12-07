// Settings > Skills: the skills every agent gets (instance.yaml overrides.all.skills.add), beside each agent's own list.
import { useState } from "react";
import { ChangeProgress, Group, IN_FLIGHT, useChanges, useFiled } from "./settings-ui";
import type { SettingsData } from "./types";

export function SkillsPage({ data }: { data: SettingsData }) {
  const { file, toast } = useChanges();
  const filed = useFiled((c) => c.kind === "all_skills");
  const held = data.skills.everyAgent;
  // The owner's edits against the saved list, so a refresh never turns an untouched box into a pending change.
  const [want, setWant] = useState<Record<string, boolean>>({});
  const rows = [...data.skills.available, ...held.filter((id) => !data.skills.available.some((s) => s.id === id)).map((id) => ({ id, description: "Its module is off or gone: untick to take it off the list." }))];
  const picked = new Set(rows.map((s) => s.id).filter((id) => want[id] ?? held.includes(id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const add = [...picked].filter((id) => !held.includes(id));
  const remove = held.filter((id) => !picked.has(id));
  const locked = busy || Boolean(filed && IN_FLIGHT.includes(filed.stage));
  const send = async () => {
    setBusy(true);
    setError("");
    try {
      const task = await file([{ kind: "all_skills", ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) }]);
      setWant({});
      toast(`Filed (${task}).`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="page wide">
      <header className="page-head">
        <h1>Skills</h1>
        <p className="muted">Skills every agent gets, such as a brand kit or a writing style. A skill's own description tells an agent when it applies. Agents' own lists stay on their pages, and removing a skill there wins.</p>
      </header>
      <Group title="Every agent" count={held.length} hint="A skill that calls connection tools is refused unless every agent holds them.">
        <ul className="br-tools">
          {rows.map((s) => (
            <li key={s.id}>
              <label>
                <input type="checkbox" disabled={locked} checked={picked.has(s.id)} onChange={(e) => setWant((w) => ({ ...w, [s.id]: e.target.checked }))} /> <code>{s.id}</code>
              </label>
              {s.description && <span className="muted"> {s.description}</span>}
            </li>
          ))}
        </ul>
        {filed && <ChangeProgress f={filed} />}
        {error && <p className="st-error" role="alert">{error}</p>}
        <div className="st-preview-actions">
          <button className="btn primary" disabled={locked || !(add.length || remove.length)} onClick={() => void send()}>Save</button>
        </div>
      </Group>
    </main>
  );
}
