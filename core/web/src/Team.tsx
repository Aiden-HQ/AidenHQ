// Agents › Teammates (#/agents): the agents you can talk to, each a quiet tile: face, "Name", one line on what it is doing, and
// who works behind it. A tile opens the teammate's page (#/agents/<key>); Rename and Pause are on its menu and save at once,
// with Undo. Hiring is the page's one primary action.
import { useState, type CSSProperties } from "react";
import { teammateNameProblem } from "@aidenhq/sdk/teammate-name";
import { useLive } from "./events";
import { agentChange, agentRev, agentsApi, enabledRev, takesChat, teammateOf, type RosterAgent } from "./kernel-agents";
import { SavedReceipt, useLiveSave } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { FleetSkeleton } from "./Skeleton";
import { Button, Dialog, EmptyState, Face, Field, Input, LinkButton, Menu, Page, PageHeader, Tile, faceProps, faceStateOf } from "./ui";
import { ago } from "./util";
import "./team.css";

/** The agents the owner can talk to, Aiden first. */
export const teammatesOf = (roster: RosterAgent[]) => roster.filter(takesChat).sort((a, b) => Number(b.key === "chief-of-staff") - Number(a.key === "chief-of-staff"));

/** One line on what a teammate is doing: what needs you, what it works on, or how long it has been idle. */
export function statusLine(a: RosterAgent, needs: number): string {
  if (a.state === "paused") return "Paused";
  if (needs) return `${needs === 1 ? "One thing needs" : `${needs} things need`} you`;
  if (a.state === "working" || a.state === "queued") return a.state === "queued" ? "About to start" : "Working";
  if (a.state === "failing") return a.stateNote ? "Its last run failed" : "Failing";
  return a.lastRunAt && Date.now() - Date.parse(a.lastRunAt) > 60_000 ? `Idle since ${ago(a.lastRunAt)}` : "Idle";
}

/** The ⋯ menu of an agent: Rename and Pause or Resume. `live` is the page's one receipt ("Saved · Undo"). */
export function AgentMenu({ agent, roster, live }: { agent: RosterAgent; roster: RosterAgent[]; live: ReturnType<typeof useLiveSave> }) {
  const [rename, setRename] = useState(false);
  const [name, setName] = useState(agent.name);
  const [busy, setBusy] = useState(false);
  const others = Object.fromEntries(roster.map((a) => [a.key, { name: a.name }]));
  const problem = name === agent.name ? undefined : teammateNameProblem(name, agent.key, others);
  const paused = agent.state === "paused";
  // The rename saves on the name's revision as of opening the dialog, so a rename made elsewhere meanwhile is refused.
  const [nameBase, setNameBase] = useState<number | null>(null);
  const openRename = () => {
    setName(agent.name);
    setNameBase(null);
    setRename(true);
    agentsApi.page(agent.key).then((p) => setNameBase(agentRev(p, "name")), live.fail);
  };
  const save = async (field: string, value: unknown, base: number) => {
    setBusy(true);
    try {
      return await live.save([agentChange(agent.id, field, value, base)]);
    } catch (e) {
      live.fail(e);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const close = () => (setRename(false), setName(agent.name));
  return (
    <>
      <Menu label={`${agent.name}: more`} items={[{ label: "Rename", onSelect: openRename }, { label: paused ? "Resume" : "Pause", onSelect: () => void save("enabled", paused, enabledRev(agent)) }]} />
      <Dialog
        open={rename}
        onClose={close}
        title={`Rename ${agent.name}`}
        actions={
          <>
            <Button variant="quiet" onClick={close}>Cancel</Button>
            <Button variant="primary" disabled={busy || nameBase === null || !!problem || name === agent.name || !name.trim()} onClick={() => nameBase !== null && void save("name", name, nameBase).then((ok) => ok && setRename(false))}>{busy ? "Renaming…" : "Rename"}</Button>
          </>
        }
      >
        <form onSubmit={(e) => (e.preventDefault(), !problem && name !== agent.name && nameBase !== null && void save("name", name, nameBase).then((ok) => ok && setRename(false)))}>
          <Field label="Name" error={problem || null} help="Its job stays the same.">
            {(id, note) => <Input id={id} aria-describedby={note} value={name} autoFocus maxLength={24} aria-invalid={!!problem} onChange={(e) => setName(e.target.value)} />}
          </Field>
        </form>
      </Dialog>
    </>
  );
}

export function TeamView({ onSignIn }: { go?: (h: string) => void; onSignIn: () => void }) {
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  const home = useQuery(QUERIES.home, onSignIn).data;
  useLive(["fleet"], rosterQ.reload);
  const live = useLiveSave(rosterQ.reload, onSignIn);
  const roster = rosterQ.data?.roster;
  const header = <PageHeader title="Your team" sub="Each teammate owns one part of your work. Talk to them by name; the agents behind them do the rest." actions={<LinkButton variant="primary" href="#/agents/hire">Hire a teammate</LinkButton>} />;
  if (!roster) return <Page label="Team">{header}{rosterQ.error ? <EmptyState>Couldn't load your team: {rosterQ.error}</EmptyState> : <FleetSkeleton groups={[4]} />}</Page>;
  const mates = teammatesOf(roster);
  const needs = (key: string) => home?.needs.rows.filter((n) => n.agent?.key === key).length ?? 0;
  const staffOf = (a: RosterAgent) => roster.filter((r) => r.reportsTo === a.id && !takesChat(r)).map((r) => r.name);
  return (
    <Page className="team" label="Team">
      {header}
      <div className="team-bar"><SavedReceipt live={live} /></div>
      {mates.length ? (
        <div className="team-grid">
          {mates.map((a, i) => {
            const n = needs(a.key);
            const staff = staffOf(a);
            return (
              <div key={a.key} className="enter" style={{ "--i": i } as CSSProperties}>
                <Tile
                  href={`#/agents/t/${a.key}`}
                  name={a.key}
                  title={teammateOf(a) ? `${a.name} · ${teammateOf(a)!.job}` : a.name}
                  tone={n ? "needs" : undefined}
                  face={<Face seed={a.key} {...faceProps(teammateOf(a)?.face)} state={faceStateOf(a, n > 0)} size={64} label={a.name} />}
                  foot={staff.length ? `Behind the scenes: ${staff.join(", ")}` : "Works on its own"}
                  action={<AgentMenu agent={a} roster={roster} live={live} />}
                >
                  {statusLine(a, n)}
                </Tile>
              </div>
            );
          })}
        </div>
      ) : (
        <EmptyState action={<LinkButton variant="primary" href="#/agents/hire">Hire a teammate</LinkButton>}>No teammate yet. Hire one to take a part of your work.</EmptyState>
      )}
    </Page>
  );
}
