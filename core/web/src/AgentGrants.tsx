// What an agent may touch, per connection: its tools by class, ticked or not. Save files one `grant` revision (Undo on the receipt);
// adding a write or destructive tool is the owner's own tap, and a tool above the module's ceiling is refused with its reason.
import { useEffect, useState } from "react";
import type { AgentPage } from "./kernel-agents";
import type { SettingSubject } from "./kernel-settings";
import type { useLiveSave } from "./live-save";
import { Button, Disclosure, Section, Tag } from "./ui";

type Grants = AgentPage["grants"][number];
export function AgentGrants({ page, live }: { page: AgentPage; live: ReturnType<typeof useLiveSave> }) {
  if (!page.grants.length) return null;
  return (
    <Section title="What it may touch" hint="Adding write or destructive tools is your call; tools above its module's ceiling are refused.">
      <div className="agp-grants">
        {page.grants.map((c) => <ConnectionGrant key={c.id} page={page} c={c} live={live} />)}
      </div>
    </Section>
  );
}

function ConnectionGrant({ page, c, live }: { page: AgentPage; c: Grants; live: ReturnType<typeof useLiveSave> }) {
  const held = c.tools.filter((t) => t.granted).map((t) => t.name);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(held));
  const dirty = picked.size !== held.length || held.some((n) => !picked.has(n));
  // What the page now holds (after a save, an Undo or a change elsewhere) replaces the picks; a save is on the revision it showed.
  const shown = held.join(",");
  useEffect(() => setPicked(new Set(shown ? shown.split(",") : [])), [shown]);
  const save = async () => {
    const subject: SettingSubject = { kind: "grant", agent: page.profile.id, connection: c.id };
    await live.save([{ subject, value: [...picked].sort(), base: c.rev }]);
  };
  return (
    <div className="agp-grant">
      <Disclosure summary={<>{c.id} <Tag tone="accent">{held.length} of {c.tools.length} tools</Tag></>}>
        <ul className="agp-tools">
          {c.tools.map((t) => (
            <li key={t.name}>
              <label>
                <input type="checkbox" checked={picked.has(t.name)} onChange={(e) => setPicked((p) => new Set(e.target.checked ? [...p, t.name] : [...p].filter((n) => n !== t.name)))} /> {t.name}
              </label>
              <Tag tone={t.class === "read" ? "neutral" : "needs"}>{t.class}</Tag>
            </li>
          ))}
        </ul>
        <div className="agp-grant-actions">
          <Button variant="quiet" disabled={!dirty} onClick={() => setPicked(new Set(held))}>Discard</Button>
          <Button variant="primary" disabled={live.busy || !dirty} onClick={() => void save()}>Save</Button>
        </div>
      </Disclosure>
    </div>
  );
}

