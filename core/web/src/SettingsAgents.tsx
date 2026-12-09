// Settings › Agents: Autonomy (how much the AI reviewer decides) and Spend (the install's limits, with what has been used
// beside each). Both are settings cards: one draft, one Save, a receipt with Undo.
import { useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { settingsApi } from "./kernel-settings";
import { SavedReceipt, useLiveSave } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { SettingsCard, History, pick } from "./SettingsForm";
import { Page, type SettingsHook } from "./settings-ui";
import { Banner, Button, Meter } from "./ui";
import type { C, Of } from "./kernel";

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

export function AutonomyPage({ settings: { data, error, reload }, onSignIn }: { settings: SettingsHook; onSignIn: () => void }) {
  const rows = pick(data?.rows ?? [], ["autonomy"]);
  const waiting = useQuery(QUERIES.home, onSignIn).data?.greeting.needs ?? 0;
  return (
    <Page title="Autonomy" sub="Every write (a push, merge, apply, deploy or outbound message) is checked before it happens. Autonomy says how much of that the AI reviewer decides and how much waits for you.">
      {error && <Banner tone="danger">Couldn't load this page: {error}.</Banner>}
      {waiting > 0 && <Banner action={<a className="btn sm" href="#/">Open Home</a>}>{waiting} {waiting === 1 ? "thing is" : "things are"} waiting on you.</Banner>}
      <div className="st-tiers">
        <div className="st-tier">
          <span className="st-tier-n">Safe writes</span>
          <p>Run at once and are recorded.</p>
        </div>
        <div className="st-tier">
          <span className="st-tier-n">Reviewed writes</span>
          <p>The AI reviewer decides when autonomy is Full; otherwise you do.</p>
        </div>
        <div className="st-tier">
          <span className="st-tier-n">Yours always</span>
          <p>One tap in Home or Telegram, or an exact typed reply.</p>
        </div>
      </div>
      {data ? (
        <SettingsCard
          rows={rows}
          reload={reload}
          onSignIn={onSignIn}
          opts={{ autonomy: { sub: "Off sends every write to you. Safe writes only runs the safe ones at once. Full lets the reviewer decide the rest.", labels: { off: "Off", tier0: "Safe writes only", full: "Full" } } }}
        />
      ) : <p className="muted">Loading…</p>}
      {data && <History rows={rows} revisions={data.revisions} reload={reload} onSignIn={onSignIn} />}
    </Page>
  );
}

/** What has been used against a limit: the words and a meter that turns amber near it. */
function Usage({ spent, cap, period }: { spent: number; cap: number; period: string }) {
  const used = cap > 0 ? spent / cap : 0;
  return (
    <span className="st-usage">
      <span>{usd(spent)} spent {period}</span>
      <Meter value={used} tone={used >= 1 ? "failed" : used >= 0.8 ? "needs" : undefined} label={`Spent ${period}: ${usd(spent)} of ${usd(cap)}`} />
    </span>
  );
}

/** The open tasks that have spent most toward the per-task limit, each with a meter against it. */
function TaskUsage({ task }: { task: Of<typeof C.SpendNow>["task"] }) {
  if (!task.tasks.length) return <span className="st-usage"><span>No open task has spent anything yet.</span></span>;
  return (
    <ul className="st-usage st-usage-tasks" aria-label="Open tasks by spend">
      {task.tasks.map(({ task: t, spent }) => {
        const used = task.cap > 0 ? spent / task.cap : 0;
        return (
          <li key={t.id}>
            <a href={`#/t/${t.id}`} title={t.title}>{t.title}</a>
            <span>{usd(spent)} of {usd(task.cap)}</span>
            <Meter value={used} tone={used >= 1 ? "failed" : used >= 0.8 ? "needs" : undefined} label={`${t.title}: ${usd(spent)} of ${usd(task.cap)}`} />
          </li>
        );
      })}
    </ul>
  );
}

export function SpendPage({ settings: { data, error, reload }, spend, onSignIn }: { settings: SettingsHook; /** What the install has spent against its day and month limits (the board's read). */ spend: Of<typeof C.SpendNow> | null; onSignIn: () => void }) {
  const rows = pick(data?.rows ?? [], ["spend_day_usd", "spend_month_usd", "task_usd"]);
  // The meters measure against the limit as saved (this page's read), not the board's older copy of it.
  const capOf = (key: string, board: number) => {
    const v = rows.find((r) => r.key === `setting:${key}`);
    const n = v ? Number(v.value ?? v.default) : NaN;
    return Number.isFinite(n) ? n : board;
  };
  return (
    <Page title="Spend" sub="A model call that would take the whole install past a limit, or one task past its own, is refused. All amounts are in US dollars.">
      {error && <Banner tone="danger">Couldn't load this page: {error}.</Banner>}
      {data ? (
        <SettingsCard
          rows={rows}
          reload={reload}
          onSignIn={onSignIn}
          opts={{
            spend_day_usd: { sub: "Across every agent, each day (it resets at midnight in your timezone).", prefix: "$", below: spend && <Usage spent={spend.day.spent} cap={capOf("spend_day_usd", spend.day.cap)} period="today" /> },
            spend_month_usd: { sub: "Across every agent, each calendar month.", prefix: "$", below: spend && <Usage spent={spend.month.spent} cap={capOf("spend_month_usd", spend.month.cap)} period="this month" /> },
            task_usd: { sub: "One task and everything it hands on.", prefix: "$", below: spend && <TaskUsage task={spend.task} /> },
          }}
        />
      ) : <p className="muted">Loading…</p>}
      {data && <History rows={rows} revisions={data.revisions} reload={reload} onSignIn={onSignIn} />}
    </Page>
  );
}

/** Settings › Skills: the skills every agent gets beside its own list, such as a brand kit or a writing style. One save, with Undo. */
export function SkillsPage({ settings: { data, error, reload }, onSignIn }: { settings: SettingsHook; onSignIn: () => void }) {
  const row = pick(data?.rows ?? [], ["agent_skills_all"])[0];
  const held = Array.isArray(row?.value) ? (row.value as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const [offered, setOffered] = useState<{ id: string; summary: string }[] | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let live = true;
    settingsApi.skills().then(
      (r) => live && setOffered(r.skills),
      (e) => (e instanceof SignInRequired ? onSignIn() : live && setProblem((e as Error).message)),
    );
    return () => void (live = false);
  }, [onSignIn]);
  const live = useLiveSave(reload, onSignIn);
  // The owner's ticks against the saved list, so a refresh never turns an untouched box into a pending change.
  const [want, setWant] = useState<Record<string, boolean>>({});
  // A skill saved earlier whose module is off or gone stays listed so it can be taken off.
  const rows = [...(offered ?? []), ...held.filter((id) => !offered?.some((s) => s.id === id)).map((id) => ({ id, summary: "Its module is off or gone: untick to take it off the list." }))];
  const picked = rows.map((s) => s.id).filter((id) => want[id] ?? held.includes(id));
  const dirty = picked.length !== held.length || picked.some((id) => !held.includes(id));
  return (
    <Page title="Skills" sub="Skills every agent gets, such as a brand kit or a writing style. A skill's own description tells an agent when it applies. An agent's own list stays on its page.">
      {(error || problem) && <Banner tone="danger">Couldn't load this page: {error || problem}.</Banner>}
      {data && offered ? (
        <section className="st-group">
          <header className="st-group-head"><h2>Every agent</h2></header>
          {rows.length ? (
            <ul className="st-skills">
              {rows.map((s) => (
                <li key={s.id}>
                  <label>
                    <input type="checkbox" disabled={live.busy || !row} checked={picked.includes(s.id)} onChange={(e) => setWant((w) => ({ ...w, [s.id]: e.target.checked }))} /> <code>{s.id}</code>
                  </label>
                  <span className="muted"> {s.summary}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted">No module offers a skill yet.</p>}
          <div className="st-save-bar">
            <Button variant="primary" disabled={live.busy || !row || !dirty} onClick={() => row && void live.save([{ subject: row.subject, value: picked, base: row.rev }]).then((ok) => ok && setWant({}))}>Save</Button>
            <SavedReceipt live={live} />
          </div>
        </section>
      ) : !error && !problem ? <p className="muted">Loading…</p> : null}
      {data && row && <History rows={[row]} revisions={data.revisions} reload={reload} onSignIn={onSignIn} />}
    </Page>
  );
}
