// An agent's Settings tab: its model (the pick for the provider in use), how many jobs it runs at once, its routines and what it may
// touch. Each control is an `agent`, `schedule` or `grant` subject saved at once; the receipt under the page's title offers Undo,
// and a save that lost to another change shows the current value.
import { useCallback, useEffect, useState } from "react";
import { AgentGrants } from "./AgentGrants";
import { useLive } from "./events";
import { SignInRequired } from "./kernel";
import type { AgentPage } from "./kernel-agents";
import { opsApi, type ScheduledRow } from "./kernel-ops";
import { providerName } from "./kernel-provider";
import { settingsApi, type SettingRow } from "./kernel-settings";
import type { useLiveSave } from "./live-save";
import { Button, Input, ModelPicker, Section, Select, Switch } from "./ui";
import { useModelCatalog } from "./useModelCatalog";
import { runAt as when } from "./util";

const EFFORTS = ["low", "medium", "high", "max"] as const;
type Models = Record<string, { model: string; effort: string } | undefined>;
const field = (page: AgentPage, name: string): SettingRow | undefined => page.settings.find((r) => r.subject.kind === "agent" && r.subject.field === name);

export function AgentSettings({ page, live, reload, onSignIn }: { page: AgentPage; live: ReturnType<typeof useLiveSave>; reload: () => unknown; onSignIn: () => void }) {
  return (
    <div className="agp-settings">
      <Model page={page} live={live} onSignIn={onSignIn} />
      <Parallel page={page} live={live} />
      <Routines page={page} live={live} reload={reload} onSignIn={onSignIn} />
      <AgentGrants page={page} live={live} />
    </div>
  );
}

/** The provider in use: the model pick is per provider, so switching provider keeps each one's pick. */
function Model({ page, live, onSignIn }: { page: AgentPage; live: ReturnType<typeof useLiveSave>; onSignIn: () => void }) {
  const [provider, setProvider] = useState<string | null>(null);
  // Read again on every settings change: a provider switched in another tab must move the pick this Save edits.
  useLive(["settings"], () => settingsApi.read("core").then((r) => setProvider(String(r.rows.find((x) => x.key === "setting:model_provider")?.value ?? "openrouter")), (e) => e instanceof SignInRequired && onSignIn()));
  const row = field(page, "models");
  const [catalog, refreshCatalog] = useModelCatalog(provider);
  const picks = (row?.value ?? {}) as Models;
  const mine = provider ? picks[provider] : undefined;
  const [model, setModel] = useState(mine?.model ?? "");
  const [effort, setEffort] = useState(mine?.effort ?? "high");
  useEffect(() => (setModel(mine?.model ?? ""), setEffort(mine?.effort ?? "high")), [mine?.model, mine?.effort]);
  const dirty = model.trim() !== (mine?.model ?? "") || effort !== (mine?.effort ?? "high");
  const save = async (next: Models) => {
    if (row) await live.save([{ subject: row.subject, value: next, base: row.rev }]);
  };
  return (
    <Section title="Model" hint={provider ? `Used when ${providerName(provider)} runs your agents. Other providers keep their own picks.` : undefined}>
      <div className="agp-field">
        <ModelPicker label="Model" value={model} onChange={setModel} catalog={catalog} recommended={[]} none="The provider's default" onOpen={refreshCatalog} />
        <Select aria-label="Effort" value={effort} options={EFFORTS.map((e) => [e, e] as const)} onChange={setEffort} />
        <Button variant="primary" disabled={!provider || !row || live.busy || !dirty || !model.trim()} onClick={() => provider && void save({ ...picks, [provider]: { model: model.trim(), effort } })}>Save</Button>
        {mine && <Button variant="quiet" disabled={live.busy} onClick={() => provider && void save(Object.fromEntries(Object.entries(picks).filter(([k]) => k !== provider)))}>Use the default</Button>}
      </div>
    </Section>
  );
}

function Parallel({ page, live }: { page: AgentPage; live: ReturnType<typeof useLiveSave> }) {
  const row = field(page, "max_parallel");
  const value = typeof row?.value === "number" ? row.value : page.profile.maxParallel;
  const [n, setN] = useState(String(value));
  useEffect(() => setN(String(value)), [value]);
  const num = Number(n);
  const bad = !Number.isInteger(num) || num < 1 || num > 10;
  return (
    <Section title="Parallel jobs" hint="How many jobs it runs at once, 1 to 10. More finish sooner and spend faster.">
      <div className="agp-field">
        <Input type="number" aria-label="Parallel jobs" min={1} max={10} step={1} aria-invalid={bad} value={n} onChange={(e) => setN(e.target.value)} />
        <Button variant="primary" disabled={!row || live.busy || bad || num === value} onClick={() => row && void live.save([{ subject: row.subject, value: num, base: row.rev }])}>Save</Button>
        {bad && <span className="live-note live-bad" role="alert">Use a whole number from 1 to 10.</span>}
      </div>
    </Section>
  );
}

/** Its routines: each pauses or resumes at once, on the revision the Scheduled page reads. */
function Routines({ page, live, reload, onSignIn }: { page: AgentPage; live: ReturnType<typeof useLiveSave>; reload: () => unknown; onSignIn: () => void }) {
  const [rows, setRows] = useState<ScheduledRow[] | null>(null);
  const load = useCallback(() => opsApi.schedules().then((r) => setRows(r.rows), (e) => (e instanceof SignInRequired ? onSignIn() : setRows([]))), [onSignIn]);
  useEffect(() => void load(), [load, page.profile.schedules]);
  const mine = (rows ?? []).filter((s) => s.agent.key === page.profile.key);
  if (!mine.length) return null;
  return (
    <Section title="Routines" hint="Each runs on its schedule while it is on.">
      <ul className="agp-routines">
        {mine.map((s) => (
          <li key={s.id}>
            <span>{s.title}</span>
            <span className="agp-routine-when">{s.paused ? "Paused" : s.nextRunAt ? `Next ${when(s.nextRunAt)}` : ""}</span>
            <Switch on={!s.paused} label={`${s.title}: ${s.paused ? "paused" : "on"}`} disabled={live.busy} onChange={(on) => void live.save([{ subject: { kind: "schedule", schedule: s.id, field: "paused" }, value: !on, base: s.revs.paused }]).then(() => void load()).then(reload)} />
          </li>
        ))}
      </ul>
    </Section>
  );
}
