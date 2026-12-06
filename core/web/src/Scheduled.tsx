// Scheduled (#/tasks/scheduled): everything that runs on its own in one list, the installed recipes and the owner's repeating
// tasks. Each row: its schedule in words, the next run, the last result (or what failed and the next step), Run now (the
// schedule doesn't move), Change time (one English field) and Pause. A projection of Paperclip's routines and the kernel's
// runs (GET /api/scheduled); nothing new is stored.
import { useCallback, useEffect, useState } from "react";
import { SignInRequired, api } from "./api";
import { SkeletonLines } from "./Skeleton";
import { cronText } from "./settings-format";
import { clockOpts } from "./util";
import type { ScheduledRow } from "./types";
import { EmptyState, PageHeader, Tag } from "./ui";
import { usePoll } from "./settings-ui";
import { DEFAULT_TIME } from "@aidenhq/sdk/schedule";
import { ScheduleField, specFromWords } from "./ScheduleField";
import { titleOf } from "./Library";
import { cap } from "./format";
import "./settings.css";
import "./modules.css";
import "./library.css";

export const wordsOf = (r: ScheduledRow) => r.words ?? (r.crons ?? []).map(cronText).join(" and ");
const at = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", ...clockOpts() });
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

export function ScheduledView({ onSignIn }: { onSignIn: () => void }) {
  const [rows, setRows] = useState<ScheduledRow[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () => api.scheduled().then((r) => (setRows(r.scheduled), setError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message))),
    [onSignIn],
  );
  useEffect(() => void load(), [load]);
  usePoll(load, 15_000);
  const header = <PageHeader title="Scheduled" sub="Everything that runs on its own: installed recipes and the tasks you set to repeat. Times are in your time zone." actions={<a className="btn" href="#/fleet/library">Browse the library</a>} />;
  return (
    <main className="mods page wide lib">
      {header}
      {!rows ? (
        error ? (
          <EmptyState action={<button className="btn" onClick={() => void load()}>Try again</button>}><strong>Couldn't load what's scheduled.</strong> {error}</EmptyState>
        ) : (
          <div className="sched-rows">{[0, 1, 2].map((i) => <div key={i} className="sched-row"><SkeletonLines lines={2} /></div>)}</div>
        )
      ) : rows.length === 0 ? (
        <EmptyState action={<a className="btn primary" href="#/fleet/library">Browse the library</a>}>
          <strong>Nothing is scheduled yet.</strong> Install a recipe, or ask Aiden in your own words: "Every weekday at 9, list my overdue tasks."
        </EmptyState>
      ) : (
        <div className="sched-rows">{rows.map((r) => <Row key={`${r.kind}:${r.id}`} r={r} reload={load} onSignIn={onSignIn} />)}</div>
      )}
    </main>
  );
}

function Row({ r, reload, onSignIn }: { r: ScheduledRow; reload: () => Promise<void>; onSignIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const act = async (f: () => Promise<string | void>) => {
    setBusy(true);
    setProblem("");
    setNote("");
    try {
      const done = await f();
      if (done) setNote(done);
      await reload();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const recurring = (body: Parameters<typeof api.recurring>[1]) => api.recurring(r.ref, body);
  const run = () => act(async () => (r.kind === "repeat" ? void (await recurring({ action: "run_now" })) : void (await api.runRoutine(r.routine)), "Started. The result arrives as a message."));
  const pause = () => act(async () => (r.kind === "repeat" ? void (await recurring({ action: r.paused ? "resume" : "pause" })) : void (await api.pauseRoutine(r.routine, !r.paused))));
  const change = () =>
    act(async () => {
      const schedule = text.trim();
      if (r.kind === "repeat") {
        // The board validates structure only: the parser here turns the owner's words into the spec, in their zone.
        // A day-only schedule ("every Monday") runs at the same default time the server applies on save.
        const typed = specFromWords(schedule, r.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, DEFAULT_TIME);
        if (!typed) throw new Error("That schedule can't be read: see the preview under the field.");
        const { words, ...spec } = typed;
        await recurring({ action: "set", schedule: spec, words });
      } else {
        // A recipe's time is the instance's setting: it goes through the same reviewed change as any other.
        const { identifier } = await api.changeSettings([{ kind: "routine", routine: r.ref, field: "schedules", value: [{ schedule, ...(r.timezone ? { timezone: r.timezone } : {}) }] }]);
        setNote(`Filed (${identifier}): the new time starts once it's applied.`);
      }
      setEditing(false);
    });
  const words = wordsOf(r);
  const failed = r.last?.ok === false;
  return (
    <article className={`sched-row${failed ? " failed" : ""}${r.paused ? " paused" : ""}`}>
      <div className="sched-main">
        <h3 className="sched-title">
          {r.kind === "repeat" ? <a href={`#/t/${r.ref}`}>{r.title}</a> : titleOf(r.title)}
          <Tag>{r.kind === "recipe" ? "Recipe" : "Repeating task"}</Tag>
          {r.paused && <Tag tone="needs">Paused</Tag>}
        </h3>
        <span className="sched-when">{cap(words)}{r.timezone ? ` · ${r.timezone}` : ""}</span>
        <span className="sched-next">{r.paused ? "Paused: it won't run until you resume it." : r.nextRunAt ? `Next run ${at(r.nextRunAt)}` : "No run scheduled"}</span>
      </div>
      <div className="sched-last" aria-label="Last result">
        {r.last ? (
          <>
            <span className="sched-last-line">
              <span className={r.last.ok === false ? "bad" : r.last.ok ? "ok" : "none"}>{r.last.summary}</span>
              {r.last.at && <span className="sched-last-at">{ago(r.last.at)}</span>}
            </span>
            {r.last.fix && <span><a className="btn sm primary" href={r.last.fix.href}>{r.last.fix.label}</a></span>}
          </>
        ) : (
          <span className="none">Hasn't run yet</span>
        )}
      </div>
      <div className="sched-actions">
        <button className="btn sm" disabled={busy || r.paused} onClick={() => void run()}>Run now</button>
        <button className="btn sm" disabled={busy} onClick={() => (setText(""), setEditing(!editing))}>Change time</button>
        <button className="btn sm" disabled={busy} onClick={() => void pause()}>{r.paused ? "Resume" : "Pause"}</button>
      </div>
      {editing && (
        <form className="sched-change" onSubmit={(e) => (e.preventDefault(), text.trim() && void change())}>
          {/* A repeat's save applies DEFAULT_TIME to a day with no time; a recipe's save (settings-change.ts) needs an explicit time. */}
          <ScheduleField value={text} onChange={setText} zone={r.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} defaultTime={r.kind === "repeat" ? DEFAULT_TIME : undefined} />
          <div className="sched-change-actions">
            <button className="btn sm" type="button" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn sm primary" disabled={busy || !text.trim()}>Save</button>
          </div>
        </form>
      )}
      {(note || problem) && <p className={`sched-note ${problem ? "st-error" : "muted small"}`} role={problem ? "alert" : "status"}>{problem || note}</p>}
    </article>
  );
}

