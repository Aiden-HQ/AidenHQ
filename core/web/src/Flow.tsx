// Agents › Flow (#/agents/flow[/<tab>]): where work went in a period. Overview counts what started, finished and failed and lists the
// slowest and, for each journey a module declares (a pull request), what is in progress, which step it is in, what it waits on and, in
// a dialog, its steps over time; Timeline draws each piece of work's events along the period. "Why didn't it arrive?" looks a name up in what the sources
// dropped or skipped, with Replay on a poisoned event and Resync on a subscription that fell behind.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SignInRequired } from "./kernel";
import { agentsApi, type Churn, type FlowRead, type Journey, type Lifecycle, type WhyHit } from "./kernel-agents";
import { Banner, Button, Dialog, EmptyState, Input, Page, PageHeader, Section, Segmented, StatBlock, StatusDot, Tabs, Tag, type StatusTone } from "./ui";
import { agoLabel } from "./util";
import "./flow.css";

const PERIODS = [["1", "1d"], ["3", "3d"], ["7", "7d"], ["14", "14d"]] as const;
type Period = (typeof PERIODS)[number][0];
const TABS = [["overview", "Overview"], ["timeline", "Timeline"]] as const;
type Tab = (typeof TABS)[number][0];
const STATUS: Record<Journey["status"], { tone: StatusTone; word: string }> = { open: { tone: "working", word: "Open" }, waiting_owner: { tone: "needs", word: "Needs you" }, done: { tone: "done", word: "Done" }, cancelled: { tone: "idle", word: "Stopped" } };

/** "40s", "12m", "1h 40m", "2d 3h". */
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}
type Row = Lifecycle["rows"][number];
const AUTHOR = { agent: "Agent", bot: "Bot", human: "Person" } as const;
const ms = (iso: string) => Date.parse(iso);
const endOf = (iso: string | null) => (iso ? ms(iso) : Date.now());
/** The wait a row is in now, if any. */
const waitingOn = (r: Row) => (r.endedAt ? undefined : r.waits.findLast((w) => !w.endedAt));
const stepNow = (r: Row) => (r.endedAt ? undefined : r.steps.findLast((s) => !s.endedAt));
const span = (j: Journey) => Date.parse(j.lastAt) - Date.parse(j.startedAt);
const words = (kind: string) => kind.replace(/[._-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
const tabOf = (): Tab => (TABS.find(([k]) => k === /^#\/?agents\/flow\/([a-z]+)/.exec(location.hash)?.[1])?.[0] ?? "overview");

export function FlowView({ onSignIn }: { onSignIn: () => void }) {
  const [tab, setTab] = useState<Tab>(tabOf);
  const [days, setDays] = useState<Period>("7");
  // The read with the period it was made for: a late answer for an earlier period never shows under this one.
  const [got, setGot] = useState<{ days: Period; data: FlowRead } | null>(null);
  const data = got?.days === days ? got.data : null;
  const [error, setError] = useState("");
  useEffect(() => {
    const on = () => location.hash.startsWith("#/agents/flow") && setTab(tabOf());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const load = useCallback(
    () => agentsApi.flow(Number(days)).then((d) => void (days === want.current && (setGot({ days, data: d }), setError(""))), (e) => days !== want.current ? undefined : (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))),
    [days, onSignIn],
  );
  const want = useRef(days);
  want.current = days;
  useEffect(() => void load(), [load]);
  return (
    <Page className="flow" label="Flow">
      <PageHeader title="Flow" sub="Where work went: what started, what finished and what stalled." actions={<Segmented label="Period" value={days} onChange={setDays} options={PERIODS} />} />
      <Tabs<Tab> label="View" value={tab} tabs={TABS} href={(k) => `#/agents/flow${k === "overview" ? "" : `/${k}`}`} />
      {error && <Banner tone="danger" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>Couldn't load flow: {error}</Banner>}
      {!data ? (error ? null : <p className="cost-empty" role="status">Loading flow…</p>) : tab === "overview" ? <Overview journeys={data.journeys} lifecycles={data.lifecycles} churn={data.churn} /> : <Timeline journeys={data.journeys} lifecycles={data.lifecycles} days={Number(days)} />}
      {tab === "overview" && <Why onSignIn={onSignIn} />}
    </Page>
  );
}

/** A module's declared journey (a pull request from opened to closed): how many are in progress or finished, how long they take, where the time goes, and the ones in progress first with the step they are in and what they wait on. */
function Lifecycles({ lifecycles }: { lifecycles: Lifecycle[] }) {
  const [open, setOpen] = useState<{ label: string; row: Row } | null>(null);
  return (
    <>
      {lifecycles.filter((l) => l.rows.length).map((l) => {
        const slow = [...l.steps].filter((x) => x.medianMs !== null).sort((a, b) => b.medianMs! - a.medianMs!)[0];
        const idle = [...l.idle].filter((x) => x.medianMs !== null).sort((a, b) => b.medianMs! - a.medianMs!)[0];
        return (
          <Section key={`${l.module}/${l.name}`} title={l.label} info="Counted from the events the module records: it starts at one kind of event and ends at another.">
            <p className="flow-note">{l.open} in progress{l.waiting ? ` (${l.waiting} waiting)` : ""} · {l.finished} finished{l.medianMs !== null ? ` · typically ${dur(l.medianMs)} to finish` : ""}</p>
            {(slow || idle) && (
              <p className="flow-note">
                {slow && l.steps.length > 1 ? `Slowest step: ${slow.label}, typically ${dur(slow.medianMs!)}.` : ""}
                {slow && l.steps.length > 1 && idle ? " " : ""}
                {idle ? `Longest wait: ${idle.label.charAt(0).toLowerCase()}${idle.label.slice(1)}, typically ${dur(idle.medianMs!)}.` : ""}
              </p>
            )}
            <ul className="flow-list">
              {l.rows.map((r) => {
                const w = waitingOn(r);
                const step = stepNow(r);
                return (
                  <li key={r.id}>
                    {r.url ? <a href={r.url} target="_blank" rel="noreferrer noopener" title={r.title ?? r.subject}>{r.subject}{r.title ? `: ${r.title}` : ""}</a> : <span title={r.title ?? r.subject}>{r.subject}{r.title ? `: ${r.title}` : ""}</span>}
                    {r.author && <Tag tone={r.author.kind === "agent" ? "accent" : "neutral"} title={r.author.name}>{AUTHOR[r.author.kind]}</Tag>}
                    <span className="flow-meta">
                      {r.endedAt ? `Finished in ${dur(ms(r.endedAt) - ms(r.startedAt))}` : `In progress for ${dur(Date.now() - ms(r.startedAt))}`}
                      {step ? ` · ${step.label}` : ""}
                      {w ? ` · ${w.label.charAt(0).toLowerCase()}${w.label.slice(1)} for ${dur(Date.now() - ms(w.startedAt))}` : ""}
                    </span>
                    {(r.steps.length > 0 || r.waits.length > 0) && <Button size="sm" variant="quiet" aria-label={`Steps of ${r.subject}`} onClick={() => setOpen({ label: l.label, row: r })}>Steps</Button>}
                  </li>
                );
              })}
            </ul>
          </Section>
        );
      })}
      <Dialog open={open !== null} onClose={() => setOpen(null)} title={open ? `${open.row.subject}${open.row.title ? `: ${open.row.title}` : ""}` : ""} wide>
        {open && <Waterfall row={open.row} />}
      </Dialog>
    </>
  );
}

/** One item's steps and waits as bars on a shared time axis, from its start to its end (or now): what it did, for how long, and where it waited. */
function Waterfall({ row }: { row: Row }) {
  const start = ms(row.startedAt);
  const end = Math.max(endOf(row.endedAt), ...row.steps.map((s) => endOf(s.endedAt)), ...row.waits.map((w) => endOf(w.endedAt)));
  const total = Math.max(end - start, 1);
  const bar = (from: string, to: string | null) => ({ left: `${((ms(from) - start) / total) * 100}%`, width: `max(3px, ${((endOf(to) - ms(from)) / total) * 100}%)` });
  const line = (key: string, label: string, from: string, to: string | null, cls: string, note?: string) => (
    <li key={key} className="flow-wf-row">
      <span className="flow-wf-label">{label}</span>
      <span className="flow-wf-track" role="img" aria-label={`${label}: ${dur(endOf(to) - ms(from))}${to ? "" : ", still going"}`}>
        <span className={`flow-wf-bar ${cls}`} style={bar(from, to)} />
      </span>
      <span className="flow-meta">{dur(endOf(to) - ms(from))}{to ? "" : " so far"}{note ? ` · ${note}` : ""}</span>
    </li>
  );
  return (
    <div className="flow-wf">
      <p className="flow-note">
        {row.author ? `${AUTHOR[row.author.kind]}: ${row.author.name} · ` : ""}
        {row.endedAt ? `Finished in ${dur(ms(row.endedAt) - start)}` : `In progress for ${dur(Date.now() - start)}`}
      </p>
      {row.steps.length > 0 && (
        <>
          <h3 className="flow-wf-head">Steps</h3>
          <ol className="flow-wf-list">{row.steps.map((s, i) => line(`s${i}`, s.label, s.startedAt, s.endedAt, "step", s.rounds > 1 ? `${s.rounds} rounds` : undefined))}</ol>
        </>
      )}
      {row.waits.length > 0 && (
        <>
          <h3 className="flow-wf-head">Waiting</h3>
          <ol className="flow-wf-list">{row.waits.map((w, i) => line(`w${i}`, w.label, w.startedAt, w.endedAt, "wait"))}</ol>
        </>
      )}
    </div>
  );
}

/** How much of the code that merged is rewritten soon after: "rewritten" counts a planned refactor too, so it points at where to look, not at defects. */
function ChurnStats({ churn }: { churn: Churn | null }) {
  if (!churn) return null;
  return (
    <Section title="Code churn" info="Of the lines pull requests added, how many a later pull request removed or changed within 30 days. It includes planned refactors.">
      <div className="flow-stats">
        <StatBlock label="Lines added" value={churn.added.toLocaleString()} />
        <StatBlock label="Rewritten within 30 days" value={churn.share30d === null ? "Too early" : `${Math.round(churn.share30d * 100)}%`} />
        <StatBlock label="Lines rewritten by 3 or more PRs" value={churn.hotLines.toLocaleString()} tone={churn.hotLines ? "bad" : undefined} />
      </div>
    </Section>
  );
}

function Overview({ journeys, lifecycles, churn }: { journeys: Journey[]; lifecycles: Lifecycle[]; churn: Churn | null }) {
  const done = journeys.filter((j) => j.status === "done").length;
  const open = journeys.filter((j) => j.status === "open" || j.status === "waiting_owner").length;
  const failed = journeys.reduce((n, j) => n + j.failed, 0);
  const slowest = useMemo(() => [...journeys].sort((a, b) => span(b) - span(a)).slice(0, 5), [journeys]);
  if (!journeys.length) return lifecycles.some((l) => l.rows.length) || churn ? <><Lifecycles lifecycles={lifecycles} /><ChurnStats churn={churn} /></> : <EmptyState>No work in this period.</EmptyState>;
  return (
    <>
      <Lifecycles lifecycles={lifecycles} />
      <ChurnStats churn={churn} />
      <div className="flow-stats">
        <StatBlock label="Started" value={journeys.length} />
        <StatBlock label="Finished" value={done} />
        <StatBlock label="Still open" value={open} />
        <StatBlock label="Failed attempts" value={failed} tone={failed ? "bad" : undefined} />
      </div>
      <Section title="Slowest">
        <ul className="flow-list">
          {slowest.map((j) => (
            <li key={j.task.id}>
              <a href={`#/t/${j.task.id}`} title={j.task.title}>{j.task.title}</a>
              <span className="flow-meta">{j.agent?.name ?? "Unassigned"} · {dur(span(j))} · {j.attempts} attempt{j.attempts === 1 ? "" : "s"}</span>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

/** One row per piece of work: its events as ticks between the period's start and now; then each declared journey's items with their steps as segments and waits beneath. */
function Timeline({ journeys, lifecycles, days }: { journeys: Journey[]; lifecycles: Lifecycle[]; days: number }) {
  const [open, setOpen] = useState<Row | null>(null);
  const items = lifecycles.filter((l) => l.rows.length);
  if (!journeys.length && !items.length) return <EmptyState>No work in this period.</EmptyState>;
  const end = Math.max(Date.now(), ...journeys.map((j) => Date.parse(j.lastAt)));
  const start = end - days * 864e5;
  const pct = (t: number) => Math.min(100, Math.max(0, ((t - start) / (end - start)) * 100));
  const at = (iso: string) => `${pct(Date.parse(iso))}%`;
  const seg = (from: string, to: string | null) => ({ left: `${pct(ms(from))}%`, width: `max(3px, ${pct(endOf(to)) - pct(ms(from))}%)` });
  return (
    <>
      <ol className="flow-rows" aria-label="Timeline">
        {journeys.map((j) => {
          const s = STATUS[j.status];
          return (
            <li key={j.task.id} className="flow-row">
              <div className="flow-row-head">
                <StatusDot tone={s.tone}>{s.word}</StatusDot>
                <a href={`#/t/${j.task.id}`} title={j.task.title}>{j.task.title}</a>
                <span className="flow-meta">{j.agent?.name ?? "Unassigned"} · {dur(span(j))}{j.failed ? ` · ${j.failed} failed` : ""}</span>
              </div>
              <div className="flow-track" role="img" aria-label={`${j.events.length} events from ${agoLabel(j.startedAt)}`}>
                <span className="flow-span" style={{ left: at(j.startedAt), width: `calc(${at(j.lastAt)} - ${at(j.startedAt)})` }} />
                {j.events.map((e, i) => <span key={`${e.at}${i}`} className="flow-tick" style={{ left: at(e.at) }} title={`${words(e.kind)}, ${agoLabel(e.at)}`} />)}
              </div>
            </li>
          );
        })}
      </ol>
      {items.map((l) => (
        <Section key={`${l.module}/${l.name}`} title={l.label}>
          <ol className="flow-rows" aria-label={l.label}>
            {l.rows.map((r) => (
              <li key={r.id} className="flow-row">
                <div className="flow-row-head pr">
                  <StatusDot tone={r.endedAt ? "done" : waitingOn(r) ? "needs" : "working"}>{r.endedAt ? "Finished" : waitingOn(r) ? "Waiting" : "In progress"}</StatusDot>
                  <span title={r.title ?? r.subject}>{r.subject}{r.title ? `: ${r.title}` : ""}</span>
                  {r.author && <Tag tone={r.author.kind === "agent" ? "accent" : "neutral"} title={r.author.name}>{AUTHOR[r.author.kind]}</Tag>}
                  <span className="flow-meta">{dur(endOf(r.endedAt) - ms(r.startedAt))}</span>
                  {(r.steps.length > 0 || r.waits.length > 0) && <Button size="sm" variant="quiet" aria-label={`Steps of ${r.subject}`} onClick={() => setOpen(r)}>Steps</Button>}
                </div>
                <div className="flow-track" role="img" aria-label={r.steps.map((s) => `${s.label} ${dur(endOf(s.endedAt) - ms(s.startedAt))}`).join(", ") || "No steps recorded"}>
                  {r.steps.map((s, i) => <span key={`s${i}`} className={`flow-seg ${i % 2 ? "alt" : ""}`} style={seg(s.startedAt, s.endedAt)} title={`${s.label}${s.rounds > 1 ? `, ${s.rounds} rounds` : ""}`} />)}
                </div>
                {r.waits.length > 0 && (
                  <div className="flow-track thin" role="img" aria-label={r.waits.map((w) => `${w.label} ${dur(endOf(w.endedAt) - ms(w.startedAt))}`).join(", ")}>
                    {r.waits.map((w, i) => <span key={`w${i}`} className="flow-seg wait" style={seg(w.startedAt, w.endedAt)} title={w.label} />)}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </Section>
      ))}
      <Dialog open={open !== null} onClose={() => setOpen(null)} title={open ? `${open.subject}${open.title ? `: ${open.title}` : ""}` : ""} wide>
        {open && <Waterfall row={open} />}
      </Dialog>
    </>
  );
}

/** "Why didn't it arrive?": what the sources did with a name, with the fix where there is one. */
function Why({ onSignIn }: { onSignIn: () => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<WhyHit[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const fail = (e: unknown) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)));
  const look = async () => {
    if (!q.trim()) return;
    setBusy("search");
    setError("");
    try {
      setHits((await agentsApi.why(q.trim())).hits);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };
  const fix = async (h: WhyHit, how: "replay" | "resync") => {
    if (!h.subscription) return;
    setBusy(`${how}:${h.subscription}:${h.position ?? ""}`);
    setError("");
    try {
      await (how === "replay" && h.position ? agentsApi.replay(h.subscription, h.position) : agentsApi.resync(h.subscription));
      await look();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title="Why didn't it arrive?" hint="Type what you expected: a sender, a channel, a repository.">
      <form className="flow-why" onSubmit={(e) => (e.preventDefault(), void look())}>
        <Input type="search" aria-label="What didn't arrive" placeholder="A name, a channel or an address" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
        <Button type="submit" disabled={busy === "search" || !q.trim()}>{busy === "search" ? "Looking…" : "Look"}</Button>
      </form>
      {error && <Banner tone="danger">{error}</Banner>}
      {hits && !hits.length && <EmptyState>Nothing was dropped or skipped for "{q.trim()}".</EmptyState>}
      {hits && hits.length > 0 && (
        <ul className="flow-list">
          {hits.map((h, i) => (
            <li key={`${h.at}${i}`}>
              <span><b>{words(h.outcome)}</b>{h.scope ? ` · ${h.scope}` : ""}{h.detail ? ` · ${h.detail}` : ""}</span>
              <span className="flow-meta">{agoLabel(h.at)}{h.resolved ? " · resolved" : ""}</span>
              {!h.resolved && h.subscription && (h.position
                ? <Button size="sm" disabled={busy !== null} onClick={() => void fix(h, "replay")}>Replay</Button>
                : <Button size="sm" disabled={busy !== null} onClick={() => void fix(h, "resync")}>Resync</Button>)}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
