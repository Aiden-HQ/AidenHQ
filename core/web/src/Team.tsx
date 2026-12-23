// Agents › Team (#/agents): the people you hand work to, one tile each (face, name, job, what it is doing and the one thing wrong
// with it), and the helpers behind them under "Behind the scenes". A tile opens the teammate's Chat tab (#/agents/t/<key>); Rename
// and Pause are on its menu and save at once, with Undo. Adding a teammate is the page's one primary action.
import { useEffect, useState, type ReactNode } from "react";
import { teammateNameProblem } from "../../sdk/src/setting-checks";
import { NEEDS_YOU, QUIET_WHY, WORK_STATE } from "../../sdk/src/state-names";
import { BehindTheScenes, PauseEveryone } from "./Agents";
import { agentChange, agentRev, agentsApi, enabledRev, isTeammate, teammateOf, type Attention, type RosterAgent, type TeammateRow } from "./kernel-agents";
import { tasksApi } from "./kernel-tasks";
import type { ConnectionTile } from "./kernel-connections";
import { andList, productNames } from "./shared/library-title";
import { SavedReceipt, useLiveSave } from "./live-save";
import { needAgents, needHref, needText } from "./needs";
import { QUERIES, teammatesQuery, useHome } from "./queries";
import { useQuery } from "./cache";
import { FleetSkeleton } from "./Skeleton";
import { BuildCard } from "./modules/apps-platform/BuildCard";
import { APP_QUERIES } from "./modules/apps-platform/hooks";
import { needsYou, openBuilds } from "./modules/apps-platform/apps-model";
import { useBuildInClaude } from "./modules/apps-platform/build-in-claude";
import { Banner, Button, Dialog, EmptyState, Face, Field, Input, LinkButton, Menu, Page, PageHeader, StatusDot, faceProps, faceStateOf, hueClass, type StatusTone } from "./ui";
import { cssVars, errText, runAt } from "./util";
import "./team.css";

/** The agents the owner can talk to, Aiden first. */
const teammatesOf = (roster: RosterAgent[]) => roster.filter(isTeammate).sort((a, b) => Number(b.key === "chief-of-staff") - Number(a.key === "chief-of-staff"));
/** The rename dialog: the name saves on the revision as of opening, so a rename made elsewhere meanwhile is refused. `hire` words it as the name step of a hire (Name them X / Keep X). */
export function RenameDialog({ agent, roster, live, open, onClose, hire }: { agent: RosterAgent; roster: RosterAgent[]; live: ReturnType<typeof useLiveSave>; open: boolean; onClose: () => void; hire?: boolean }) {
  const [name, setName] = useState(agent.name);
  const [busy, setBusy] = useState(false);
  const [nameBase, setNameBase] = useState<number | null>(null);
  const others = Object.fromEntries(roster.map((a) => [a.key, { name: a.name }]));
  const problem = name === agent.name ? undefined : teammateNameProblem(name, agent.key, others);
  useEffect(() => {
    if (!open) return;
    setName(agent.name);
    setNameBase(null);
    agentsApi.page(agent.key).then((p) => setNameBase(agentRev(p, "name")), live.fail);
  }, [open, agent.key]);
  const save = async () => {
    if (nameBase === null || problem || !name.trim()) return;
    if (name === agent.name) return onClose();
    setBusy(true);
    try {
      if (await live.save([agentChange(agent.id, "name", name, nameBase)])) onClose();
    } catch (e) {
      live.fail(e);
    } finally {
      setBusy(false);
    }
  };
  const same = name === agent.name;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={hire ? `Name ${agent.name}` : `Rename ${agent.name}`}
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>{hire ? `Keep ${agent.name}` : "Cancel"}</Button>
          <Button variant="primary" disabled={busy || nameBase === null || !!problem || (!hire && same) || !name.trim()} onClick={() => void save()}>{busy ? "Saving…" : hire ? (same ? `Keep ${agent.name}` : `Name them ${name.trim()}`) : "Rename"}</Button>
        </>
      }
    >
      <form onSubmit={(e) => (e.preventDefault(), void save())}>
        <Field label="Name" error={problem || null} help={hire ? "What they do stays the same. You can rename them any time from Your team." : "What it does stays the same."}>
          {(id, note) => <Input id={id} aria-describedby={note} value={name} autoFocus maxLength={24} aria-invalid={!!problem} onChange={(e) => setName(e.target.value)} />}
        </Field>
      </form>
    </Dialog>
  );
}

/** The ⋯ menu of an agent: Rename and Pause or Resume. `live` is the page's one receipt ("Saved · Undo"). */
function AgentMenu({ agent, roster, live }: { agent: RosterAgent; roster: RosterAgent[]; live: ReturnType<typeof useLiveSave> }) {
  const [rename, setRename] = useState(false);
  const paused = agent.state === "paused";
  const toggle = async () => {
    try {
      await live.save([agentChange(agent.id, "enabled", paused, enabledRev(agent))]);
    } catch (e) {
      live.fail(e);
    }
  };
  return (
    <>
      <Menu label={`${agent.name}: more`} items={[{ label: "Rename", onSelect: () => setRename(true) }, { label: paused ? "Resume" : "Pause", onSelect: () => void toggle() }, { label: "Settings", onSelect: () => (location.hash = `#/agents/all/${agent.key}/settings`) }]} />
      <RenameDialog agent={agent} roster={roster} live={live} open={rename} onClose={() => setRename(false)} />
    </>
  );
}

/** A tile's one line: its state and what goes with it, and at most one thing wrong with it, with the press that sorts it. */
type Tile = { tone: StatusTone; state: string; detail?: string; problem?: { text: ReactNode; action: ReactNode } };

type Press = { busy: boolean; run: (f: () => Promise<unknown>) => void };

/** What a teammate is doing and what is wrong with it, most pressing first: not set up, waiting on you, failed, behind, quiet, routines paused. */
function tileOf(a: RosterAgent, mate: TeammateRow | undefined, o: { needs: { text: string; href: string } | undefined; needCount: number; attention: Attention; connections: ConnectionTile[]; noModel: boolean; press: Press; live: ReturnType<typeof useLiveSave> }): Tile {
  const { attention, press } = o;
  const failed = attention.failed.find((r) => r.agent.key === a.key);
  const behind = attention.behind.find((r) => r.agent.key === a.key);
  const quiet = attention.idle.find((r) => r.agent.key === a.key);
  const next = a.schedules.filter((s) => !s.paused && s.nextRunAt).sort((x, y) => x.nextRunAt!.localeCompare(y.nextRunAt!))[0];
  const notSetUp = mate?.onTeam && mate.connections.length > 0 ? productNames(mate.connections, o.connections) : undefined;
  const state: Pick<Tile, "tone" | "state" | "detail"> =
    a.state === "paused" ? { tone: "needs", state: WORK_STATE.paused }
    : o.needCount ? { tone: "needs", state: NEEDS_YOU, detail: o.needs?.text }
    : o.noModel || notSetUp ? { tone: "idle", state: WORK_STATE.notSetUp }
    : a.state === "working" ? { tone: "working", state: WORK_STATE.working, detail: a.now[0]?.title }
    : a.state === "queued" ? { tone: "idle", state: WORK_STATE.queued }
    : a.state === "failing" || failed ? { tone: "failed", state: WORK_STATE.failed }
    : quiet ? { tone: "needs", state: WORK_STATE.quiet }
    : { tone: "idle", state: WORK_STATE.ready, detail: next ? `${next.title} ${runAt(next.nextRunAt!)}` : undefined };
  const act = (label: string, f: () => Promise<unknown>) => <Button size="sm" disabled={press.busy} onClick={() => press.run(f)}>{label}</Button>;
  const problem: Tile["problem"] =
    a.state === "paused" ? { text: "Takes no new work.", action: act("Resume", () => o.live.save([agentChange(a.id, "enabled", true, enabledRev(a))])) }
    : notSetUp ? { text: `Connect ${andList(notSetUp)}.`, action: <LinkButton size="sm" href="#/connections">Set up {a.name}</LinkButton> }
    : o.needCount && o.needs ? { text: o.needCount > 1 ? `${o.needCount} things wait for you.` : "", action: <LinkButton size="sm" href={o.needs.href}>Review</LinkButton> }
    : failed ? { text: <a href={`#/t/${failed.task.id}`}>{failed.task.title} failed{failed.why ? `: ${failed.why.text}` : "."}</a>, action: act("Try again", () => tasksApi.retry(failed.task.id)) }
    : behind ? { text: `Missed updates from ${behind.sources.join(", ") || behind.kinds.join(", ") || "what it listens for"}.`, action: act("Catch up", () => agentsApi.resync(behind.id)) }
    : quiet ? { text: `${QUIET_WHY}: ${quiet.task.title}`, action: <LinkButton size="sm" href={`#/t/${quiet.task.id}`}>Open</LinkButton> }
    : mate?.onTeam && a.module === mate.module && a.schedules.some((s) => s.paused) ? { text: "Repeating tasks paused.", action: act("Start", () => agentsApi.start(mate.ref)) }
    : undefined;
  return { ...state, problem };
}

export function TeamView() {
  const rosterQ = useQuery(QUERIES.roster);
  const home = useHome().data;
  const live = useLiveSave(rosterQ.reload);
  const hires = useQuery(APP_QUERIES.teammateBuilds);
  const mates_ = useQuery(teammatesQuery).data?.rows;
  const conns = useQuery(QUERIES.connections).data;
  const claude = useBuildInClaude("teammate");
  const [pausing, setPausing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const data = rosterQ.data;
  const roster = data?.roster;
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await f();
      await rosterQ.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const header = (
    <PageHeader
      title="Your team"
      sub="The people you hand work to. Aiden leads them."
      actions={
        <>
          <LinkButton variant="primary" href="#/agents/add">Add a teammate</LinkButton>
          <Menu
            label="Pause every agent, or build one in Claude"
            items={[...(roster?.some((a) => a.state !== "paused") ? [{ label: "Pause every agent", onSelect: () => setPausing(true) }] : []), { label: "Build in Claude", onSelect: () => void claude.start() }]}
          />
        </>
      }
    />
  );
  if (!data || !roster)
    return (
      <Page className="team" label="Team">
        {header}
        {rosterQ.error ? <EmptyState action={<Button variant="primary" onClick={() => void rosterQ.reload()}>Try again</Button>}><strong>Couldn't load your team.</strong> {rosterQ.error}</EmptyState> : <FleetSkeleton groups={[4]} />}
      </Page>
    );
  const mates = teammatesOf(roster);
  const needsOf = (key: string) => home?.needs.rows.filter((n) => needAgents(n).includes(key)) ?? [];
  // Hires under way: a teammate being designed or just built that is not yet on the team.
  const building = openBuilds(mates.map((a) => ({ name: a.key })), hires.data?.builds ?? []).sort((x, y) => Number(!!needsYou(y)) - Number(!!needsYou(x)) || y.updated_at - x.updated_at);
  const connections = conns ? [...conns.tiles, ...conns.added] : [];
  // Nothing runs without a model: said once, above the cards.
  const noModel = home?.getStarted?.model.ready === false;
  return (
    <Page className="team" label="Team">
      {header}
      <div className="team-bar"><SavedReceipt live={live} /></div>
      {noModel && <Banner action={<LinkButton size="sm" href="#/settings/model">Connect a model</LinkButton>}>Nobody is ready until a model is connected.</Banner>}
      {claude.panel}
      {error && <p className="offline" role="alert">{error}</p>}
      {building.length > 0 && (
        <div className="apps-cards team-builds" aria-label="Agents being built">
          {building.map((b) => <BuildCard key={b.name} b={b} href={`#/agents/m/apps/hire/${b.name}`} />)}
        </div>
      )}
      {mates.length ? (
        <div className="team-grid">
          {mates.map((a, i) => {
            const rows = needsOf(a.key);
            const first = rows[0];
            const mate = mates_?.find((r) => r.key === a.key);
            const job = teammateOf(a)?.job;
            const t = tileOf(a, mate, { needs: first && { text: needText(first), href: needHref(first) }, needCount: rows.length, attention: data.attention, connections, noModel, press: { busy, run: (f) => void run(f) }, live });
            return (
              <div key={a.key} className="enter" style={cssVars({ "--i": i })}>
                <article className={`ui-tile mate-tile ${hueClass(a.key)}${t.tone === "needs" && rows.length ? " ui-tile-needs" : t.tone === "failed" ? " ui-tile-failed" : ""}`}>
                  <div className="ui-tile-head">
                    <Face seed={a.key} {...faceProps(teammateOf(a)?.face)} state={faceStateOf(a, rows.length > 0)} size={44} label={a.name} />
                    <h3 className="ui-tile-title">
                      <a href={`#/agents/t/${a.key}`}>{a.name}</a>
                      {job && <span className="job">{job}</span>}
                    </h3>
                    <AgentMenu agent={a} roster={roster} live={live} />
                  </div>
                  <div className="tile-state">
                    <StatusDot tone={t.tone}>{t.state}</StatusDot>
                    {t.detail && <span>{t.detail}</span>}
                  </div>
                  {t.problem && (
                    <div className="mate-problem">
                      <span>{t.problem.text}</span>
                      {t.problem.action}
                    </div>
                  )}
                </article>
              </div>
            );
          })}
        </div>
      ) : (
        <EmptyState action={<LinkButton variant="primary" href="#/agents/add">Add a teammate</LinkButton>}>No agent yet. Add one to take a part of your work.</EmptyState>
      )}
      <BehindTheScenes roster={roster} attention={data.attention} reload={rosterQ.reload} />
      <PauseEveryone open={pausing} onClose={() => setPausing(false)} roster={roster} live={live} />
    </Page>
  );
}
