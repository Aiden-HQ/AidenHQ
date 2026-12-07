// Agents › Flow (#/agents/flow[/<tab>]): where work went in a period. Overview counts what started, finished and failed and lists the
// slowest; Timeline draws each piece of work's events along the period. "Why didn't it arrive?" looks a name up in what the sources
// dropped or skipped, with Replay on a poisoned event and Resync on a subscription that fell behind.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SignInRequired } from "./kernel";
import { agentsApi, type FlowRead, type Journey, type Lifecycle, type WhyHit } from "./kernel-agents";
import { Banner, Button, EmptyState, Input, Page, PageHeader, Section, Segmented, StatBlock, StatusDot, Tabs, type StatusTone } from "./ui";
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
      {!data ? (error ? null : <p className="cost-empty" role="status">Loading flow…</p>) : tab === "overview" ? <Overview journeys={data.journeys} lifecycles={data.lifecycles} /> : <Timeline journeys={data.journeys} days={Number(days)} />}
      {tab === "overview" && <Why onSignIn={onSignIn} />}
    </Page>
  );
}

/** A module's declared journey (a pull request from opened to closed): how many are in progress or finished, how long they take, and the ones in progress first. */
function Lifecycles({ lifecycles }: { lifecycles: Lifecycle[] }) {
  return (
    <>
      {lifecycles.filter((l) => l.rows.length).map((l) => (
        <Section key={`${l.module}/${l.name}`} title={l.label} info="Counted from the events the module records: it starts at one kind of event and ends at another.">
          <p className="flow-note">{l.open} in progress · {l.finished} finished{l.medianMs !== null ? ` · typically ${dur(l.medianMs)} to finish` : ""}</p>
          <ul className="flow-list">
            {l.rows.map((r) => (
              <li key={r.id}>
                {r.url ? <a href={r.url} target="_blank" rel="noreferrer noopener" title={r.title ?? r.subject}>{r.subject}{r.title ? `: ${r.title}` : ""}</a> : <span title={r.title ?? r.subject}>{r.subject}{r.title ? `: ${r.title}` : ""}</span>}
                <span className="flow-meta">{r.endedAt ? `Finished in ${dur(Date.parse(r.endedAt) - Date.parse(r.startedAt))}` : `In progress for ${dur(Date.now() - Date.parse(r.startedAt))}`}</span>
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </>
  );
}

function Overview({ journeys, lifecycles }: { journeys: Journey[]; lifecycles: Lifecycle[] }) {
  const done = journeys.filter((j) => j.status === "done").length;
  const open = journeys.filter((j) => j.status === "open" || j.status === "waiting_owner").length;
  const failed = journeys.reduce((n, j) => n + j.failed, 0);
  const slowest = useMemo(() => [...journeys].sort((a, b) => span(b) - span(a)).slice(0, 5), [journeys]);
  if (!journeys.length) return lifecycles.some((l) => l.rows.length) ? <Lifecycles lifecycles={lifecycles} /> : <EmptyState>No work in this period.</EmptyState>;
  return (
    <>
      <Lifecycles lifecycles={lifecycles} />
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

/** One row per piece of work: its events as ticks between the period's start and now. */
function Timeline({ journeys, days }: { journeys: Journey[]; days: number }) {
  if (!journeys.length) return <EmptyState>No work in this period.</EmptyState>;
  const end = Math.max(Date.now(), ...journeys.map((j) => Date.parse(j.lastAt)));
  const start = end - days * 864e5;
  const at = (iso: string) => `${Math.min(100, Math.max(0, ((Date.parse(iso) - start) / (end - start)) * 100))}%`;
  return (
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
