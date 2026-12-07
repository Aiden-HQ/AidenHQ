// Team (#/team): the teammates, each a card with its face and state, "Name · Role", what it is doing now, Rename, and who
// works behind it. A card opens the teammate's page (#/team/<key>). Hidden agents are on Team › All agents.
import { useRef, useState, type CSSProperties } from "react";
import { SignInRequired, api } from "./api";
import { load } from "./cache";
import { useLive } from "./events";
import { QUERIES, useQuery } from "./queries";
import { useBuildInClaude } from "./build-in-claude";
import { BuildCard } from "./modules/apps-platform/BuildCard";
import { LaunchBar, type LaunchSection } from "./LaunchBar";
import { matching, needsYou, openBuilds } from "./modules/apps-platform/apps-model";
import { usePoll } from "./settings-ui";
import { FleetSkeleton } from "./Skeleton";
import type { BuildRow, RosterAgent } from "./types";
import { Button, Dialog, EmptyState, Face, Field, Input, Monogram, Page, PageHeader, Tile, faceProps, faceStateOf } from "./ui";
import { teammateNameProblem } from "@aidenhq/sdk/teammate-name";
import { ago } from "./util";
import "./team.css";
import "./modules/apps-platform/apps.css";

/** The roster's teammates (an agent with a `teammate:` block), Aiden first. */
const teammatesOf = (roster: RosterAgent[]) => roster.filter((a) => a.key && a.teammate).sort((a, b) => Number(b.key === "chief-of-staff") - Number(a.key === "chief-of-staff"));

/** One line on what a teammate is doing: what needs you, what it works on, or how long it has been idle. */
export function statusLine(a: RosterAgent, needs: number): string {
  if (a.state === "paused") return "Paused";
  if (needs) return `${needs === 1 ? "One thing needs" : `${needs} things need`} you`;
  if (a.state === "working" || a.state === "queued") return a.stateNote ?? (a.state === "queued" ? "About to start" : "Working");
  if (a.state === "failing") return a.stateNote ?? "Its last run failed";
  return a.lastRunAt ? `Idle since ${ago(a.lastRunAt)}` : "Idle";
}

export function TeamView({ go, onSignIn }: { go: (h: string) => void; onSignIn: () => void }) {
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  const home = useQuery(QUERIES.home, onSignIn).data;
  useLive(["fleet"], rosterQ.reload, 30_000);
  const hires = useQuery(QUERIES.teammateBuilds, onSignIn);
  usePoll(hires.reload, 10_000);
  const roster = rosterQ.data?.roster;
  if (!roster) return <Page label="Team">{rosterQ.error ? <EmptyState>Couldn't load your team: {rosterQ.error}</EmptyState> : <FleetSkeleton groups={[4]} />}</Page>;
  const mates = teammatesOf(roster);
  const building = openBuilds(mates.map((a) => ({ name: a.key! })), hires.data?.builds ?? []).sort((x, y) => Number(!!needsYou(y)) - Number(!!needsYou(x)) || y.updated_at - x.updated_at);
  const names = new Map(roster.map((a) => [a.key, a.name]));
  const needs = (key: string) => home?.needs.filter((n) => n.teammate.key === key).length ?? 0;
  return (
    <Page className="team" label="Team">
      <PageHeader title="Your team" sub="Each teammate owns one part of your work. Talk to them by name; the agents behind them do the rest." />
      <HireBar mates={mates} builds={hires.data?.builds ?? []} loaded={!!hires.data} go={go} reload={hires.reload} onSignIn={onSignIn} />
      {building.length > 0 && (
        <div className="apps-cards team-builds">
          {building.map((b) => <BuildCard key={b.name} b={b} href={`#/team/hire/${b.name}`} />)}
        </div>
      )}
      <div className="team-grid">
        {mates.map((a, i) => {
          const n = needs(a.key!);
          const staff = a.teammate!.staff.map((k) => names.get(k) ?? k);
          return (
            <div key={a.key} className="enter" style={{ "--i": i } as CSSProperties}>
              <Tile
                href={`#/team/${a.key}`}
                name={a.key!}
                title={`${a.name} · ${a.teammate!.job}`}
                tone={n ? "needs" : undefined}
                face={<Face seed={a.key!} {...faceProps(a.teammate!.face)} state={faceStateOf(a, n > 0)} size={64} label={a.name} />}
                foot={staff.length ? `Behind the scenes: ${staff.join(", ")}` : "Works on its own"}
                action={<RenameButton agent={a} roster={roster} />}
              >
                {statusLine(a, n)}
              </Tile>
            </div>
          );
        })}
        <div className="enter" style={{ "--i": mates.length } as CSSProperties}>
          <Tile tone="ghost" href="#/team/hire" name="hire" title="Hire a teammate" face={<span className="team-plus" aria-hidden>+</span>}>
            Pick one ready to add: security, repo upkeep and more.
          </Tile>
        </div>
      </div>
    </Page>
  );
}

/**
 * The one bar at the top of Team: type to open a teammate or a hire under way, or describe one to hire. The Agent Architect
 * gets "New teammate: <text>" through a chat and the hire opens in its Studio (#/team/hire/<name>) once its record exists.
 */
function HireBar({ mates, builds, loaded, go, reload, onSignIn }: { mates: RosterAgent[]; builds: BuildRow[]; loaded: boolean; go: (h: string) => void; reload: () => Promise<unknown>; onSignIn: () => void }) {
  const buildersQ = useQuery(QUERIES.builders, onSignIn);
  const builders = buildersQ.data;
  const claude = useBuildInClaude("teammate");
  const [q, setQ] = useState("");
  const [filing, setFiling] = useState<"" | "busy" | string>("");
  const input = useRef<HTMLInputElement>(null);
  const builder = builders?.teammate;
  const open = openBuilds(mates.map((a) => ({ name: a.key! })), builds);
  const people = mates.map((a) => ({ name: a.key!, title: `${a.name} · ${a.teammate!.job}` }));
  const found = matching(q, people, open).slice(0, 5);
  const text = q.trim();
  const busy = filing === "busy";

  async function file() {
    if (!builder || busy) return;
    setFiling("busy");
    let identifier: string;
    try {
      ({ identifier } = await api.newChat(`New teammate: ${text}`, builder.key));
    } catch (e) {
      return setFiling(`Couldn't ask the Agent Architect: ${(e as Error).message}`);
    }
    // Filed: the owner lands in its Studio, by the hire's name when the record exists, else by the request (HireStudio holds it until then).
    const fresh = await api.teammateBuilds().then((r) => r.builds.find((b) => b.task === identifier), () => undefined);
    void reload();
    setFiling("");
    go(`#/team/hire/${fresh?.name ?? identifier.toLowerCase()}`);
  }

  const mate = (name: string) => mates.find((a) => a.key === name);
  const openSection: LaunchSection = {
    label: "Open",
    rows: found.map((m) => {
      const a = mate(m.name);
      return { key: `open-${m.name}`, icon: a ? <Face seed={a.key!} {...faceProps(a.teammate!.face)} size={32} label={a.name} /> : <Monogram name={m.name} size={32} />, title: m.title, run: () => go(a && !open.some((b) => b.name === m.name) ? `#/team/${m.name}` : `#/team/hire/${m.name}`) };
    }),
    empty: <>No teammate matches “{text}”.</>,
  };
  const fresh: LaunchSection = {
    label: "New teammate",
    rows: [
      ...(builder ? [{ key: "hire", icon: <span className="lb-plus" aria-hidden>+</span>, title: <>Hire “{text}”</>, sub: "The Agent Architect writes a design you can comment on, then builds it", run: () => void file(), disabled: busy }] : []),
      { key: "claude", icon: <span className="lb-code" aria-hidden>‹›</span>, title: "Build it in Claude Code instead", sub: "Copies a prompt for your own session; it lands here when done", run: () => void claude.start(text), disabled: busy },
    ],
  };
  // Text that names a teammate opens it (Enter never files a hire then); otherwise the new-teammate rows lead.
  const sections = !loaded || !(builders || buildersQ.error) ? [] : found.length ? [openSection, fresh] : [fresh, openSection];
  return (
    <div className="apps-ask team-ask">
      <LaunchBar label="Open a teammate or hire one" placeholder="Describe a teammate to hire…" value={q} onChange={(v) => (setQ(v), filing && !busy && setFiling(""))} sections={sections} inputRef={input} />
      {busy ? <p className="apps-note" role="status">Asking the Agent Architect…</p> : filing && <p className="apps-note apps-error" role="alert">{filing}</p>}
      {claude.panel}
    </div>
  );
}

/**
 * Rename a teammate: the name is checked as it is typed with the rule the server uses (no other agent's name or key), then
 * filed as a settings change; it applies on the next apply.
 */
export function RenameButton({ agent, roster }: { agent: RosterAgent; roster: RosterAgent[] }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(agent.name);
  const [error, setError] = useState("");
  const [filed, setFiled] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const others = Object.fromEntries(roster.filter((a) => a.key).map((a) => [a.key!, { name: a.name }]));
  const problem = name === agent.name ? undefined : teammateNameProblem(name, agent.key!, others);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await api.changeSettings([{ kind: "agent", agent: agent.key!, field: "name", value: name }]);
      setFiled(r.identifier);
      // ignore: the roster refreshes on the next event or poll
      void load(QUERIES.roster.key, QUERIES.roster.fetch, QUERIES.roster.persist, true).catch(() => {});
    } catch (e) {
      setError(e instanceof SignInRequired ? "Sign in again to rename." : (e as Error).message);
    }
    setBusy(false);
  };
  const close = () => (setOpen(false), setFiled(null), setError(""), setName(agent.name));
  return (
    <>
      <Button size="sm" onClick={() => (setName(agent.name), setOpen(true))}>Rename</Button>
      <Dialog
        open={open}
        onClose={close}
        title={`Rename ${agent.name}`}
        actions={
          filed ? (
            <Button onClick={close}>Done</Button>
          ) : (
            <>
              <Button variant="quiet" onClick={close}>Cancel</Button>
              <Button variant="primary" disabled={busy || !!problem || name === agent.name} onClick={() => void save()}>{busy ? "Renaming…" : "Rename"}</Button>
            </>
          )
        }
      >
        {filed ? (
          <p>
            Filed as <a href={`#/t/${filed}`}>{filed}</a>; {name} is the new name once it applies.
          </p>
        ) : (
          <form onSubmit={(e) => (e.preventDefault(), !problem && name !== agent.name && void save())}>
            <Field label="Name" error={problem || error || null} help={`${agent.teammate?.job ?? "Its job"} stays the same.`}>
              {(id, note) => <Input id={id} aria-describedby={note} value={name} autoFocus maxLength={24} aria-invalid={!!problem || !!error} onChange={(e) => setName(e.target.value)} />}
            </Field>
          </form>
        )}
      </Dialog>
    </>
  );
}
