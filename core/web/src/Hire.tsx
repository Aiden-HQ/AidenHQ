// Agents › Hire (#/agents/hire): the teammates the modules declare (face, "Name · Job", what it says it does; Add turns its module
// on, Start sets one on the team up, Connect goes to the Connections door), then the modules that bring one: what is on your team,
// then what can be added (a module that is off turns on at once; one a marketplace lists installs from the Library).
// The bar at the top describes one that isn't listed: the Agent Architect looks for an existing teammate first, then builds one, and the
// hire opens in its Studio (#/agents/m/apps/hire/<request>). `?setup=<ref>` marks that teammate's card.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useEvents } from "./events";
import { SignInRequired } from "./kernel";
import { agentsApi, type TeammateRow } from "./kernel-agents";
import { chatApi, sendRequests } from "./kernel-chat";
import type { Listing, ModuleRow } from "./kernel-modules";
import { ModuleStatus, moduleState, publisher, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt } from "./live-save";
import { BUILDER_KEYS } from "./modules/apps-platform/data";
import { QUERIES, useQuery } from "./queries";
import { titleOf } from "./shared/library-title";
import { SkeletonLines } from "./Skeleton";
import { Button, EmptyState, Face, Input, LinkButton, Page, PageHeader, Section, StatusDot, Tag, Tile, TileGrid, faceProps } from "./ui";
import "./hire.css";

export function Hire({ setup, onSignIn }: { setup?: string; onSignIn: () => void }) {
  const q = useQuery(QUERIES.modules, onSignIn);
  const [mates, setMates] = useState<TeammateRow[] | null>(null);
  const loadMates = useCallback(() => agentsApi.teammates().then((t) => setMates(t.rows), (e) => (e instanceof SignInRequired ? onSignIn() : setMates([]))), [onSignIn]);
  useEffect(() => void loadMates(), [loadMates]);
  useEvents(["settings", "fleet"], () => (void q.reload(), void loadMates()));
  const sw = useModuleSwitch(() => Promise.all([q.reload(), loadMates()]), onSignIn);
  const [search, setSearch] = useState("");
  // The module just added: the one next step is connecting what it needs.
  const [added, setAdded] = useState<string | null>(null);
  const needle = search.trim().toLowerCase();
  const hit = (name: string, title: string, description: string) => !needle || `${name} ${title} ${description}`.toLowerCase().includes(needle);
  const mods = q.data?.modules;
  const team = useMemo(() => (mods ?? []).filter((m) => m.on && hit(m.name, m.title, m.description)), [mods, needle]);
  const off = useMemo(() => (mods ?? []).filter((m) => !m.on && hit(m.name, m.title, m.description)), [mods, needle]);
  const listed = useMemo(() => (q.data?.library ?? []).filter((l) => hit(l.name, l.title, l.description)), [q.data, needle]);
  const people = useMemo(() => (mates ?? []).filter((r) => hit(r.name, r.job, `${r.sample} ${r.module} ${r.connections.join(" ")}`)), [mates, needle]);
  const header = <PageHeader title="Hire a teammate" sub="Each teammate does one job well. Add one here, then connect what it needs." actions={<LinkButton href="#/agents/modules">Manage modules</LinkButton>} />;
  if (!mods)
    return (
      <Page className="hire" label="Hire a teammate">
        {header}
        {q.error ? <EmptyState action={<button className="btn" onClick={() => void q.reload()}>Try again</button>}><strong>Couldn't load teammates.</strong> {q.error}</EmptyState> : <SkeletonLines lines={6} />}
      </Page>
    );
  const add = async (m: ModuleRow) => {
    if (await sw.live.save([{ subject: { kind: "module", module: m.name }, value: { on: true, ...(m.source ? { source: m.source } : {}) }, base: m.rev }])) setAdded(m.title);
  };
  const addable = (m: ModuleRow) => <Button size="sm" onClick={() => void add(m)}>Add</Button>;
  const fromMarket = (l: Listing) => <LinkButton size="sm" href={`#/agents/library?entry=${encodeURIComponent(`${l.name}@${l.marketplace}`)}`}>Add</LinkButton>;
  return (
    <Page className="hire" label="Hire a teammate">
      {header}
      <HireBar onSignIn={onSignIn} />
      <div className="hire-controls">
        <label className="hire-search">
          <Input type="search" placeholder="Search by job, name or tool" aria-label="Search teammates" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <SavedReceipt live={sw.live} />
      </div>
      {added && sw.live.receipt && <p className="hire-next" role="status">{added} is on. <a href="#/connections">Connect what it needs</a>.</p>}
      {people.length > 0 && (
        <Section title="Teammates" count={people.length}>
          <div className="hire-grid">
            {people.map((r, i) => <TeammateCard key={r.ref} row={r} i={i} marked={r.ref === setup} mod={mods.find((m) => m.name === r.module)} onAdd={(m) => void add(m)} onSignIn={onSignIn} />)}
          </div>
        </Section>
      )}
      {team.length + off.length + listed.length + people.length === 0 ? (
        <EmptyState action={<a className="btn" href="#/agents/library">Browse the library</a>}>{needle ? `Nothing matches “${search.trim()}”.` : "Nothing to add yet."}</EmptyState>
      ) : (
        <div className="hire-groups">
          {team.length > 0 && (
            <Section title="On your team" count={team.length}>
              <TileGrid>
                {team.map((m) => (
                  <Tile key={m.name} href={`#/agents/modules/${m.name}`} name={m.title} title={m.title} status={<ModuleStatus s={moduleState(m)} />} foot={m.tier === "official" ? undefined : publisher(m)}>{m.description}</Tile>
                ))}
              </TileGrid>
            </Section>
          )}
          {off.length + listed.length > 0 && (
            <Section title="Available to add" count={off.length + listed.length}>
              <TileGrid>
                {off.map((m) => (
                  <Tile key={m.name} href={`#/agents/modules/${m.name}`} name={m.title} title={m.title} foot={publisher(m)} action={addable(m)}>{m.description}</Tile>
                ))}
                {listed.map((l) => (
                  <Tile key={`${l.marketplace}/${l.name}`} href={`#/agents/library?entry=${encodeURIComponent(`${l.name}@${l.marketplace}`)}`} name={l.title || titleOf(l.name)} title={l.title || titleOf(l.name)} foot={`${titleOf(l.marketplace)} marketplace`} action={fromMarket(l)}>{l.description}</Tile>
                ))}
              </TileGrid>
            </Section>
          )}
        </div>
      )}
      {sw.dialog}
    </Page>
  );
}

/**
 * The page's one primary action: describe the job in a sentence and the Agent Architect looks for an existing teammate first, then
 * designs one. "New teammate: <text>" goes to its chat; the owner lands in the hire's Studio, which holds the request open by its
 * identifier until the Architect's record exists. Without the agent builder on the roster the bar says where to turn it on.
 */
function HireBar({ onSignIn }: { onSignIn: () => void }) {
  const [builder, setBuilder] = useState<boolean | null>(null);
  // Read again when a module or an agent changes, so turning the agent builder on from this page enables the bar.
  const readBuilder = useCallback(() => agentsApi.read().then((r) => setBuilder(r.roster.some((a) => a.key === BUILDER_KEYS.teammate && a.state !== "paused")), (e) => (e instanceof SignInRequired ? onSignIn() : setBuilder(false))), [onSignIn]);
  useEffect(() => void readBuilder(), [readBuilder]);
  useEvents(["settings", "fleet"], () => void readBuilder());
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requests = useRef(sendRequests());
  const job = text.trim();
  const file = async () => {
    if (!job || busy) return;
    setBusy(true);
    setError("");
    const words = `New teammate: ${job}`;
    try {
      const { identifier } = await chatApi.start(BUILDER_KEYS.teammate, words, requests.current.idFor(words));
      // The owner may have moved on while it was filed: only the page that asked is taken to the Studio.
      if (location.hash.startsWith("#/agents/hire")) location.hash = `#/agents/m/apps/hire/${identifier.toLowerCase()}`;
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError(`Couldn't ask the Agent Architect: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="hire-bar" onSubmit={(e) => (e.preventDefault(), void file())}>
      <label className="hire-bar-label" htmlFor="hire-describe">Describe the job in one sentence</label>
      <div className="hire-bar-row">
        <Input id="hire-describe" placeholder="e.g. Follow up on every open deal and tell me what is stuck" value={text} disabled={builder === false} onChange={(e) => setText(e.target.value)} />
        <Button type="submit" variant="primary" disabled={!job || busy || !builder}>{busy ? "Asking…" : "Hire"}</Button>
      </div>
      {builder === false ? (
        <p className="hire-bar-note">Describing a new teammate needs the agent builder. <a href="#/agents/modules">Turn it on in Modules</a>.</p>
      ) : error ? (
        <p className="hire-bar-note hire-bar-error" role="alert">{error}</p>
      ) : (
        <p className="hire-bar-note">The Agent Architect checks your team for a match first, then writes a design you can comment on and builds it.</p>
      )}
    </form>
  );
}

/**
 * One teammate as the owner meets it. Not on the team: Add turns its module on (Undo on the receipt). On the team: Connect while
 * its module still needs a connection, else Open, and Start resumes its paused routines (and its staff's) as one save.
 */
function TeammateCard({ row, i, marked, mod, onAdd, onSignIn }: { row: TeammateRow; i: number; marked: boolean; mod?: ModuleRow; onAdd: (m: ModuleRow) => void; onSignIn: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try {
      const r = await agentsApi.start(row.ref);
      setNote(r.resumed ? `${row.name} is set up: ${r.resumed === 1 ? "one routine" : `${r.resumed} routines`} resumed.` : `${row.name} is set up.`);
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const needs = row.onTeam && row.connections.length > 0;
  return (
    <article className={`hire-card ui-card lift enter${marked ? " on" : ""}`} style={{ "--i": Math.min(i, 12) } as CSSProperties}>
      <div className="hire-card-head">
        <Face seed={row.key} {...faceProps(row.face)} size={48} label={row.name} />
        <div className="hire-card-who">
          <h3><b>{row.name}</b> · {row.job}</h3>
          <span className="hire-card-market">{titleOf(row.module)}</span>
        </div>
      </div>
      {row.sample && <p className="hire-card-desc">{row.sample}</p>}
      {note && <p className="hire-card-note" role="status">{note}</p>}
      <div className="hire-card-foot">
        {row.onTeam ? <StatusDot tone={needs ? "needs" : "ok"}>{needs ? "Needs a connection" : "On your team"}</StatusDot> : <Tag>Not added</Tag>}
        <span className="hire-card-actions">
          {!row.onTeam ? (
            mod ? <Button size="sm" onClick={() => onAdd(mod)}>Add</Button> : <LinkButton size="sm" href={`#/agents/library?entry=${encodeURIComponent(row.module)}`}>Add</LinkButton>
          ) : needs ? (
            <LinkButton size="sm" href="#/connections">Connect</LinkButton>
          ) : (
            <>
              <Button size="sm" variant="quiet" disabled={busy} title="Resumes its paused routines" onClick={() => void start()}>{busy ? "Starting…" : "Start"}</Button>
              <LinkButton size="sm" href={`#/agents/t/${row.key}`}>Open</LinkButton>
            </>
          )}
        </span>
      </div>
    </article>
  );
}
