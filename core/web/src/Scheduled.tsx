// Tasks › Scheduled (#/tasks/scheduled): everything that runs on its own, the owner's routines first and AidenHQ's own upkeep
// under Maintenance. Each row: the switch, what runs and who runs it, its time in words, the next run, how the last one went,
// Run now (the schedule doesn't move) and Change (the time, one English field). Rows are the board read's `schedules`; saves are
// live revisions of the schedule's fields.
import { useState } from "react";
import { HttpStatusError } from "./kernel";
import { opsApi, type ScheduledRow } from "./kernel-ops";
import { scheduleChange, settingsApi } from "./kernel-settings";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { QueryPage } from "./QueryPage";
import { SkeletonLines } from "./Skeleton";
import { cronText } from "./settings-format";
import { WORK_STATE } from "../../sdk/src/state-names";
import { agoLabel, errText, inZone } from "./util";
import { EmptyState, Section, Switch } from "./ui";
import { ScheduleField, readSchedule } from "./ScheduleField";
import { cap } from "./format";
import { andList, productNames } from "./shared/library-title";
import "./settings.css";
import "./modules.css";
import "./library.css";

const message = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "This schedule changed elsewhere. It now shows the latest." : errText(e);

export function ScheduledView() {
  const q = useQuery(QUERIES.board);
  const conns = useQuery(QUERIES.connections).data;
  const tiles = conns ? [...conns.tiles, ...conns.added] : [];
  const loading = <div className="sched-rows">{[0, 1, 2].map((i) => <div key={i} className="sched-row"><SkeletonLines lines={2} /></div>)}</div>;
  const more = <a className="quiet-link" href="#/agents/add">Add more</a>;
  return (
    <QueryPage q={q} what="what's scheduled" label="Scheduled" className="mods lib" header={null} skeleton={loading}>
      {({ schedules: rows }) => {
        if (!rows.length)
          return (
            <EmptyState action={<a className="btn primary" href="#/agents/add">Add to your team</a>}>
              <strong>Nothing is scheduled yet.</strong> Add a recipe, or ask Aiden in your own words: "Every weekday at 9, list my overdue tasks."
            </EmptyState>
          );
        // One zone for everything is said once; a routine read in another one says its own.
        const zones = [...new Set(rows.map((r) => r.tz))];
        const zone = zones.length === 1 ? zones[0] : undefined;
        const yours = rows.filter((r) => !r.maintenance);
        const upkeep = rows.filter((r) => r.maintenance);
        const list = (of: ScheduledRow[]) => <div className="sched-rows">{of.map((r) => <ScheduleRow key={r.id} r={r} waiting={andList(productNames(r.waiting, tiles))} zone={zone} stale={q.stale} reload={q.reload} />)}</div>;
        return (
          <>
            <Section title="Yours" hint={zone ? `Times are ${zone} time.` : "Times are in each routine's time zone."} aside={more}>
              {yours.length ? list(yours) : <p className="mod-none">Nothing of yours is scheduled. Add a recipe, or ask Aiden to do something every week.</p>}
            </Section>
            {upkeep.length > 0 && <Section title="Maintenance" hint="What AidenHQ runs to look after itself.">{list(upkeep)}</Section>}
          </>
        );
      }}
    </QueryPage>
  );
}

function ScheduleRow({ r, waiting, zone, stale, reload }: { r: ScheduledRow; waiting: string; zone: string | undefined; stale: boolean; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  // The cron revision the row showed when editing began: a change saved elsewhere since refreshes the row but not this base.
  const [base, setBase] = useState(0);
  const act = async (f: () => Promise<string | void>) => {
    setBusy(true);
    setProblem("");
    setNote("");
    try {
      const done = await f();
      if (done) setNote(done);
      await reload();
    } catch (e) {
      {
        setProblem(message(e));
        if (e instanceof HttpStatusError && e.code === "stale_base") await reload();
      }
    } finally {
      setBusy(false);
    }
  };
  const run = () =>
    act(async () => {
      await opsApi.runNow(r.id);
      return "Started. The result arrives as a message.";
    });
  const save = (field: "paused" | "cron", value: unknown, base: number) => settingsApi.save([scheduleChange(r.id, field, value, base)]);
  const pause = () => act(async () => void (await save("paused", !r.paused, r.revs.paused)));
  const change = () =>
    act(async () => {
      const read = readSchedule(text);
      if (!read.ok) throw new Error(`${read.error}. Try "${read.examples[0]}".`);
      const cron = read.cron;
      // The save rides the revision captured when editing began, so a change made elsewhere since is a conflict, not overwritten.
      await save("cron", cron, base);
      setEditing(false);
      return "Saved. The next run follows the new time.";
    });
  const failedLast = r.last?.state === "failed" || r.last?.state === "refused";
  return (
    <article className={`sched-row${r.paused ? " paused" : ""}${failedLast ? " failed" : ""}`}>
      <Switch on={!r.paused} label={`${r.title}: ${r.paused ? "paused" : "on"}`} disabled={busy} onChange={() => void pause()} />
      <div className="sched-main">
        <h3 className="sched-title">{r.task ? <a href={`#/t/${r.task}`}>{r.title}</a> : r.title}</h3>
        <span className="sched-when">
          {r.agent.name} · {cap(cronText(r.cron))}{r.tz !== zone && ` · ${r.tz}`}
          {!r.paused && (r.nextRunAt ? ` · next ${inZone(r.nextRunAt, r.tz)}` : " · no run scheduled")}
        </span>
        {r.paused ? <span className="sched-next">Paused: it won't run until you turn it on.</span>
        : r.waiting.length > 0 ? <span className="sched-waiting">Waiting for {waiting}: it skips each slot until then. <a href="#/connections">Connect</a></span>
        : r.last ? (
          <span className={`sched-result${failedLast ? " bad" : ""}`}>
            {failedLast ? WORK_STATE.failed : r.last.state === "done" ? "Worked" : r.last.state}
            {r.lastRunAt && <span title="The last time this routine came due. A paused one skips its slots."> {agoLabel(r.lastRunAt)}</span>}
            {failedLast && r.last.why ? `: ${r.last.why.text.slice(0, 120)}` : ""} · <a href={`#/r/${r.last.run}`}>{failedLast ? "See why" : "Open run"}</a>
          </span>
        ) : null}
      </div>
      <div className="sched-actions">
        <button className="btn sm" disabled={busy || r.paused || stale} onClick={() => void run()}>Run now</button>
        <button className="btn sm" disabled={busy} aria-expanded={editing} aria-label={`Change when ${r.title} runs`} onClick={() => (setText(r.cron), setBase(r.revs.cron), setEditing(!editing))}>Change</button>
      </div>
      {editing && (
        <form className="sched-change" onSubmit={(e) => (e.preventDefault(), readSchedule(text).ok && void change())}>
          <ScheduleField value={text} onChange={setText} zone={r.tz} disabled={busy} />
          <div className="sched-change-actions">
            <button className="btn sm" type="button" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn sm primary" disabled={busy || !readSchedule(text).ok}>Save</button>
          </div>
        </form>
      )}
      {(note || problem) && <p className={`sched-note ${problem ? "st-error" : "muted small"}`} role={problem ? "alert" : "status"}>{problem || note}</p>}
    </article>
  );
}
