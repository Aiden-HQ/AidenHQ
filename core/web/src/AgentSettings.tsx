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
import { settingsApi, type RevisionRow, type SettingRow } from "./kernel-settings";
import { QUERIES, useQuery } from "./queries";
import { titleOf } from "./shared/library-title";
import type { useLiveSave } from "./live-save";
import { ScheduleField } from "./ScheduleField";
import { Button, Disclosure, Field, Input, ModelPicker, Section, Select, Switch } from "./ui";
import { useModelCatalog } from "./useModelCatalog";
import { ago, runAt as when } from "./util";

const EFFORTS = ["low", "medium", "high", "max"] as const;
type Models = Record<string, { model: string; effort: string } | undefined>;
const field = (page: AgentPage, name: string): SettingRow | undefined => page.settings.find((r) => r.subject.kind === "agent" && r.subject.field === name);

export function AgentSettings({ page, live, reload, onSignIn }: { page: AgentPage; live: ReturnType<typeof useLiveSave>; reload: () => unknown; onSignIn: () => void }) {
  return (
    <div className="agp-settings">
      <Model page={page} live={live} onSignIn={onSignIn} />
      <Parallel page={page} live={live} />
      <Described page={page} live={live} />
      <Routines page={page} live={live} reload={reload} onSignIn={onSignIn} />
      <AgentGrants page={page} live={live} />
      <Details page={page} onSignIn={onSignIn} />
      <Recent page={page} live={live} />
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

// What an instance may say about an agent: one trimmed line each, as the kernel checks (kinds/agent-text.ts).
const DESCRIBED = [
  { field: "title", label: "Title", max: 200, hint: "Its role in one line." },
  { field: "description", label: "Description", max: 1000, hint: "What it is for: teammates read this to decide who gets a task." },
] as const;
const problem = (v: string, max: number) => (!v.trim() ? "Write at least a word." : /[\r\n]/.test(v) ? "Keep it to one line." : v.trim().length > max ? `Use at most ${max.toLocaleString("en-US")} characters.` : null);

/** How the agent is described: the module's title and description, which the instance may replace (Reset brings the module's back). One Save sends what changed as one revision. */
function Described({ page, live }: { page: AgentPage; live: ReturnType<typeof useLiveSave> }) {
  const rows = DESCRIBED.map((d) => ({ ...d, row: field(page, d.field) }));
  const current = (r: SettingRow | undefined) => (typeof r?.value === "string" ? r.value : "");
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(rows.map((r) => [r.field, current(r.row)])));
  // What the page now holds for a field replaces that field's draft (after a save, an undo or a change from elsewhere); the other
  // field's unsaved edit is kept.
  const [shown, setShown] = useState<Record<string, string>>(() => Object.fromEntries(rows.map((r) => [r.field, `${r.row?.rev ?? 0}:${current(r.row)}`])));
  useEffect(() => {
    const changed = rows.filter((r) => shown[r.field] !== `${r.row?.rev ?? 0}:${current(r.row)}`);
    if (!changed.length) return;
    setShown((p) => ({ ...p, ...Object.fromEntries(changed.map((r) => [r.field, `${r.row?.rev ?? 0}:${current(r.row)}`])) }));
    setDraft((p) => ({ ...p, ...Object.fromEntries(changed.map((r) => [r.field, current(r.row)])) }));
  }, [rows, shown]);
  if (rows.some((r) => !r.row)) return null;
  const dirty = rows.filter((r) => draft[r.field] !== current(r.row));
  const bad = dirty.map((r) => problem(draft[r.field] ?? "", r.max)).find(Boolean);
  const send = (changes: { subject: SettingRow["subject"]; value: unknown; base: number }[]) => live.save(changes).catch((e: unknown) => live.fail(e));
  return (
    <Section title="How it is described" hint="Teammates read this to decide who gets a task. Your wording replaces the module's until you reset it.">
      <div className="agp-described">
        {rows.map(({ field: name, label, hint, row }) => {
          // Reset needs a module default to go back to: an agent made by hand has none.
          const def = typeof row?.default === "string" ? row.default : undefined;
          return (
            <div key={name} className="agp-described-row">
              <label>
                <span className="agp-described-label">{label}</span>
                {name === "title" ? (
                  <Input aria-label={label} maxLength={400} value={draft[name] ?? ""} onChange={(e) => setDraft({ ...draft, [name]: e.target.value })} />
                ) : (
                  <textarea className="ui-input agp-text" aria-label={label} rows={3} readOnly={live.busy} value={draft[name] ?? ""} onChange={(e) => setDraft({ ...draft, [name]: e.target.value.replace(/[\r\n]+/g, " ") })} />
                )}
              </label>
              <div className="agp-described-note">
                <span>{row?.overridden ? (def ? `The module says: ${def}` : "Your wording") : hint}</span>
                {row?.overridden && def !== undefined && (
                  <Button variant="quiet" disabled={live.busy} onClick={() => row && void send([{ subject: row.subject, value: null, base: row.rev }])}>Reset</Button>
                )}
              </div>
            </div>
          );
        })}
        <div className="agp-field">
          <Button variant="primary" disabled={live.busy || !dirty.length || Boolean(bad)} onClick={() => void send(dirty.flatMap((r) => (r.row ? [{ subject: r.row.subject, value: (draft[r.field] ?? "").trim(), base: r.row.rev }] : [])))}>Save</Button>
          {bad && <span className="live-note live-bad" role="alert">{bad}</span>}
        </div>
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
            <RoutineTime key={`${s.revs.cron}.${s.revs.tz}`} s={s} live={live} done={() => void load().then(reload)} />
            <RoutineModel key={`${s.revs.model}`} s={s} live={live} done={() => void load().then(reload)} />
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** Where the agent comes from and whom it reports to. */
function Details({ page, onSignIn }: { page: AgentPage; onSignIn: () => void }) {
  const roster = useQuery(QUERIES.roster, onSignIn).data?.roster;
  const p = page.profile;
  const boss = roster?.find((a) => a.id === p.reportsTo);
  return (
    <Section title="Details">
      <dl className="fleet-facts">
        <dt>From</dt>
        <dd>{p.module ? `${titleOf(p.module)} module` : "Your agent"}</dd>
        <dt>Reports to</dt>
        <dd>{boss ? <a href={`#/agents/all/${boss.key}`}>{boss.name}</a> : "Nobody"}</dd>
      </dl>
    </Section>
  );
}

const WHAT: Record<string, string> = { name: "Name", enabled: "Paused or resumed", models: "Model", max_parallel: "Parallel jobs" };

/** The settings changes to this agent (not its handbook, which has its own History), newest first. */
function Recent({ page, live }: { page: AgentPage; live: ReturnType<typeof useLiveSave> }) {
  const id = page.profile.id.toLowerCase();
  const [rows, setRows] = useState<RevisionRow[] | null>(null);
  useEffect(() => {
    void Promise.all(Object.keys(WHAT).map((f) => settingsApi.revisions(`agent:${id}:${f}`, 10))).then(
      (all) => setRows([...new Map(all.flatMap((a) => a.revisions).map((r) => [r.id, r])).values()].sort((x, y) => y.seq - x.seq).slice(0, 10)),
      () => setRows([]),
    );
  }, [id, live.receipt]);
  if (!rows?.length) return null;
  return (
    <Section title="Recent changes">
      <ul className="mod-changes">
        {rows.map((r) => (
          <li key={r.id}>
            <span className="mod-change-what">{r.changes.map((c) => WHAT[c.subject.split(":")[2] ?? ""] ?? "Setting").join(", ")} {r.undoes ? "restored" : "changed"}</span>
            <span className="mod-change-who">{r.by.name}, {ago(r.at)}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

const validZone = (z: string) => {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: z }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

/** When one routine runs: its cron line and the time zone it is read in, saved together as the fields that changed. */
export function RoutineTime({ s, live, done }: { s: ScheduledRow; live: ReturnType<typeof useLiveSave>; done: () => void }) {
  const [cron, setCron] = useState(s.cron);
  const [tz, setTz] = useState(s.tz);
  const changes = [
    ...(cron.trim() !== s.cron ? [{ subject: { kind: "schedule" as const, schedule: s.id, field: "cron" as const }, value: cron.trim(), base: s.revs.cron }] : []),
    ...(tz.trim() !== s.tz ? [{ subject: { kind: "schedule" as const, schedule: s.id, field: "tz" as const }, value: tz.trim(), base: s.revs.tz }] : []),
  ];
  const bad = !validZone(tz.trim()) ? "Not a time zone (for example Asia/Dubai)." : !cron.trim() ? "A schedule needs a cron line." : "";
  return (
    <div className="agp-routine-time">
      <Disclosure summary="Change when it runs">
        <ScheduleField value={cron} onChange={setCron} zone={validZone(tz.trim()) ? tz.trim() : s.tz} />
        <Field label="Time zone" error={validZone(tz.trim()) ? null : "Not a time zone (for example Asia/Dubai)."}>
          {(id, d) => <Input id={id} aria-describedby={d} value={tz} onChange={(e) => setTz(e.target.value)} placeholder="Asia/Dubai" autoComplete="off" spellCheck={false} />}
        </Field>
        <Button size="sm" variant="primary" disabled={live.busy || !changes.length || Boolean(bad)} onClick={() => void live.save(changes).then(done)}>Save time</Button>
      </Disclosure>
    </div>
  );
}

/** The model one routine's runs use in place of the agent's: the owner's pick, or the module's own (Reset returns to it). */
export function RoutineModel({ s, live, done }: { s: ScheduledRow; live: ReturnType<typeof useLiveSave>; done: () => void }) {
  const [model, setModel] = useState(s.model ?? "");
  const [catalog, refreshCatalog] = useModelCatalog("openrouter"); // a routine's model id is OpenRouter's
  const save = (value: string | null) => void live.save([{ subject: { kind: "schedule", schedule: s.id, field: "model" }, value, base: s.revs.model }]).then(done);
  return (
    <div className="agp-routine-time">
      <Disclosure summary={s.model ? `Runs on ${s.model}` : "Runs on the agent's model"}>
        <ModelPicker label={`${s.title}: model`} value={model} onChange={setModel} catalog={catalog} recommended={[]} none={s.modelDefault ? `The module's model (${s.modelDefault})` : "The agent's model"} onOpen={refreshCatalog} />
        <Button size="sm" variant="primary" disabled={live.busy || model.trim() === (s.model ?? "")} onClick={() => save(model.trim() || null)}>Save model</Button>
        {s.model !== s.modelDefault && <Button size="sm" variant="quiet" disabled={live.busy} onClick={() => save(null)}>{s.modelDefault ? `Reset to ${s.modelDefault}` : "Reset to the agent's model"}</Button>}
      </Disclosure>
    </div>
  );
}
