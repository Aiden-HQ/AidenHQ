// A teammate's page (#/team/<key>[/c/<chat>]): who it is and what it does now, Pause, one Advanced link; its chat (the
// newest open one, any of its chats from the switcher, or a new one) beside a generic side column: what it does, its recent
// work, how it is set up (its modules' declared settings) and the team behind it. Nothing here is per-module.
import { useEffect, useId, useState } from "react";
import { SignInRequired, api } from "./api";
import { load, useCached } from "./cache";
import { AgentChat, EarlierChat, useMates } from "./ChatPane";
import { useLive } from "./events";
import { QUERIES, agentTimelineQuery, chatsQuery, useQuery } from "./queries";
import { RenameButton, statusLine } from "./Team";
import { TeammateReach } from "./TeammateReach";
import { SkeletonLines } from "./Skeleton";
import type { Assignee, RosterAgent, SettingRow } from "./types";
import { Banner, Button, Card, Disclosure, EmptyState, Face, Facts, LinkButton, Menu, Page, SectionCard, StatusDot, Tag, faceProps, faceStateOf, type TagTone } from "./ui";
import { modelShort, settingOmitted, settingSummary, settingTitle, yamlValue } from "./settings-format";
import { ago } from "./util";
import "./team.css";

type Toast = (text: string, action?: { label: string; run: () => void }) => void;
const OUTCOME: Record<string, [string, TagTone]> = { running: ["Running", "accent"], done: ["Done", "ok"], failed: ["Failed", "failed"], stopped: ["Stopped", "neutral"] };
const settingsQuery = { key: "settings", fetch: api.settings, persist: false as const };


export function TeammateView({ agentKey, chat, text, crew, faces, prefix, go, onSignIn, toast, mobile }: { agentKey: string; chat?: string; text?: string; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  useLive(["fleet"], rosterQ.reload);
  const roster = rosterQ.data?.roster;
  const a = roster?.find((r) => r.key === agentKey);
  // An agent that isn't a teammate has its own page under All agents.
  useEffect(() => {
    if (a && !a.teammate) location.replace(`#/agents/all/${agentKey}`);
  }, [a, agentKey]);
  if (!roster) return <Page label="Teammate">{rosterQ.error ? <EmptyState>Couldn't load your team: {rosterQ.error}</EmptyState> : <SkeletonLines lines={6} />}</Page>;
  if (!a)
    return (
      <Page label="Teammate">
        <EmptyState action={<a className="btn" href="#/team">Your team</a>}>No teammate called {agentKey}.</EmptyState>
      </Page>
    );
  if (!a.teammate) return null;
  return <Mate key={a.key} a={a} roster={roster} chat={chat} text={text} crew={crew} faces={faces} prefix={prefix} go={go} onSignIn={onSignIn} toast={toast} mobile={mobile} />;
}

function Mate({ a, roster, chat, text, crew, faces, prefix, go, onSignIn, toast, mobile }: { a: RosterAgent; roster: RosterAgent[]; chat?: string; text?: string; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const key = a.key!;
  const t = a.teammate!;
  const home = useQuery(QUERIES.home, onSignIn).data;
  const needs = home?.needs.rows.filter((n) => n.agent?.key === key).length ?? 0;
  const pages = useQuery(QUERIES.pages, onSignIn).data?.pages ?? [];
  const modules = useQuery(QUERIES.modules, onSignIn).data?.modules ?? [];
  const [note, setNote] = useState("");
  const paused = a.state === "paused";
  const pause = async () => {
    try {
      await api.pauseAgent(key, { paused: !paused });
      setNote("");
      // ignore: the roster refreshes on the next event or poll
      void load(QUERIES.roster.key, QUERIES.roster.fetch, QUERIES.roster.persist, true).catch(() => {});
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setNote(`Couldn't ${paused ? "resume" : "pause"} ${a.name}: ${(e as Error).message}`);
    }
  };
  // One Advanced link: the first controlled module's page, else its settings.
  const mod = t.controls[0];
  const page = mod ? pages.find((p) => p.module === mod) : undefined;
  const modRow = modules.find((m) => m.name === mod && !m.browse);
  const advanced = mod && (page ? { href: `#/team/m/${page.id}`, label: page.title } : { href: `#/team/modules/${modRow?.id ?? mod}/settings`, label: mod });
  const state = faceStateOf(a, needs > 0);
  const tone = paused ? "idle" : state === "needs" ? "needs" : state === "working" ? "working" : a.state === "failing" ? "failed" : "idle";
  return (
    <Page className="mate" label={a.name}>
      <a className="mate-back" href="#/team">← Your team</a>
      <Card className="mate-card">
        <div className="mate-head">
        <Face seed={key} {...faceProps(t.face)} state={state} size={96} label={a.name} />
        <span className="mate-who">
          <span className="mate-name"><h1>{a.name}</h1><span className="mate-job">· {t.job}</span><RenameButton agent={a} roster={roster} /></span>
          <StatusDot tone={tone}>{statusLine(a, needs)}</StatusDot>
          {a.title && <p className="mate-desc">{a.title}</p>}
        </span>
        <span className="mate-actions">
          <Button onClick={() => void pause()}>{paused ? `Resume ${a.name}` : `Pause ${a.name}`}</Button>
          {advanced && <LinkButton href={advanced.href}>Advanced: {advanced.label} settings ↗</LinkButton>}
        </span>
        </div>
        {note && <Banner tone="danger">{note}</Banner>}
      </Card>
      <div className="mate-grid">
        <ChatCard a={a} chat={chat} text={text} crew={crew} faces={faces} prefix={prefix} go={go} onSignIn={onSignIn} toast={toast} mobile={mobile} />
        <aside className="mate-side" aria-label={`About ${a.name}`}>
          <SectionCard title={`What ${a.name} does`}>
            <p className="mate-p">{a.title ?? t.sample}</p>
          </SectionCard>
          <ModelCard a={a} />
          <TeammateReach agentKey={key} name={a.name} onSignIn={onSignIn} />
          <RecentWork a={a} onSignIn={onSignIn} />
          <SetUp a={a} onSignIn={onSignIn} />
          {t.staff.length > 0 && (
            <Card>
              <Disclosure summary={`Team behind ${a.name} (${t.staff.length})`}>
              <div className="mate-staff">
                {t.staff.map((k) => {
                  const s = roster.find((r) => r.key === k);
                  return <a key={k} href={`#/team/agents/${k}`}>{s?.name ?? k}{s?.title ? ` · ${s.title}` : ""}</a>;
                })}
              </div>
              </Disclosure>
            </Card>
          )}
        </aside>
      </div>
    </Page>
  );
}

/** Its configured model (the same value the Settings → Model editor reads), with the way to change it. */
export function ModelCard({ a }: { a: RosterAgent }) {
  return (
    <SectionCard title="Model" action={<a href={`#/team/agents/${a.key}/settings`}>Change</a>}>
      <Facts items={[["Configured model", a.model ? <code title={a.model}>{modelShort(a.model)}</code> : "the runner's default"]]} />
    </SectionCard>
  );
}

/** The chat: the agent's one continuous chat, or an earlier one read only (`#/agents/<key>/c/<chat>`). */
function ChatCard({ a, chat, go, onSignIn, toast, mobile }: { a: RosterAgent; chat?: string; text?: string; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const agent = { key: a.key!, name: a.name };
  const mates = useMates(onSignIn);
  const earlier = useQuery(chatsQuery(agent.key), onSignIn).data?.earlier ?? [];
  const tools = earlier.length ? (
    <Menu label={`${a.name}'s earlier chats`} items={[{ label: "Current chat", onSelect: () => go(`#/agents/${agent.key}`) }, ...earlier.map((c) => ({ label: `${c.task.title} · ${ago(c.updatedAt)}`, onSelect: () => go(`#/agents/${agent.key}/c/${c.task.id}`) }))]} />
  ) : undefined;
  const props = { agent, mobile, mates, go, onSignIn, toast };
  return (
    <div className="mate-chat-wrap">
      <SectionCard title={`Chat with ${a.name}`} meta={mobile ? undefined : "Tell it what you want; it changes its own settings and shows you exactly what changed."} action={tools} flush>
        <div className="mate-chat">{chat ? <EarlierChat key={chat} task={chat} {...props} /> : <AgentChat {...props} />}</div>
      </SectionCard>
    </div>
  );
}

function RecentWork({ a, onSignIn }: { a: RosterAgent; onSignIn: () => void }) {
  const q = useQuery(agentTimelineQuery(a.key!), onSignIn);
  const rows = (q.data ?? []).filter((e) => e.task.identifier).slice(0, 5);
  return (
    <SectionCard title="Recent work" action={<a href={`#/team/agents/${a.key}/activity`}>All work →</a>}>
      {q.data === undefined ? (
        <SkeletonLines lines={3} />
      ) : rows.length ? (
        <ul className="mate-work">
          {rows.map((e) => {
            const [word, tone] = OUTCOME[e.outcome] ?? [e.state, "neutral" as const];
            return (
              <li key={e.id}>
                <Tag tone={tone}>{word}</Tag>
                <a href={`#/t/${e.task.identifier}`} title={e.task.title ?? ""}>{e.task.title ?? e.task.identifier}</a>
                {e.startedAt && <time>{ago(e.startedAt)}</time>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mate-p">Nothing yet. Work {a.name} does shows here.</p>
      )}
    </SectionCard>
  );
}

/** Its controlled modules' declared settings, in words; changes go through the teammate itself. */
function SetUp({ a, onSignIn }: { a: RosterAgent; onSignIn: () => void }) {
  const q = useCached(settingsQuery.key, settingsQuery.fetch, { persist: false, onSignIn });
  const controls = a.teammate!.controls;
  const rows = (q.data?.settings ?? []).filter((s) => controls.includes(s.module));
  if (!controls.length || (q.data && !rows.length)) return null;
  return (
    <SectionCard title={`How ${a.name} is set up`}>
      {q.data ? <Facts items={rows.map((s) => [settingTitle(s), <SettingValue key={s.key} row={s} />, s.doc] as const)} /> : <SkeletonLines lines={3} />}
      <p className="mate-foot">Change any of this by asking {a.name}.</p>
    </SectionCard>
  );
}

/** A setting's value in the card: its summary, and a Show all button when the summary leaves part of the value out. */
function SettingValue({ row }: { row: SettingRow }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const summary = settingSummary(row.value, row.values);
  const full = yamlValue(row.value);
  // A list cut to three names, a list of objects shown by name only, or a long summary: the rest is hidden behind the toggle.
  // A value without a toggle is never clamped, so nothing on the card is hidden without a way to reach it.
  const cut = settingOmitted(row.value) || summary.length > 120;
  if (!cut) return <span className="mate-val" title={full}>{summary}</span>;
  return (
    <span className="mate-val-wrap">
      <span id={id} className={`mate-val mate-val-cut${open ? " open" : ""}`} title={full}>{open ? full : summary}</span>
      <button type="button" className="link-btn small mate-more" aria-expanded={open} aria-controls={id} aria-label={`${open ? "Show less" : "Show all"} of ${settingTitle(row)}`} onClick={() => setOpen(!open)}>
        {open ? "Show less" : "Show all"}
      </button>
    </span>
  );
}

