// Add › Browse: describe who you need, then one grid of everything that can be added (agents, repeating tasks and apps: what
// ships off and what the owner's sources list), searched and filtered. Add turns one on in one press, with a receipt (Connect,
// name, Undo); a listing from a source opens the install dialog. A card's name opens its details. Packages that only bring a
// connection are on Connections, and system parts are under Settings.
import { useEffect, useMemo, useRef, useState } from "react";
import { openAsk } from "./AskAiden";
import { actionOf } from "./Connections";
import { FirstLook } from "./FirstLook";
import { InstallDialog, isEntry } from "./InstallDialog";
import { agentsApi, type RosterAgent, type TeammateRow } from "./kernel-agents";
import { chatApi, sendRequests } from "./kernel-chat";
import type { ConnectionTile } from "./kernel-connections";
import type { Listing, ModuleRow } from "./kernel-modules";
import { marketName, Marketplaces } from "./Marketplaces";
import { addKind, ADD_KINDS, KINDS_WORD, type AddKind } from "./brings";
import { publisher, turnOnChanges, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt } from "./live-save";
import { BuildCard } from "./modules/apps-platform/BuildCard";
import { needsYou, openBuilds } from "./modules/apps-platform/apps-model";
import { APP_QUERIES } from "./modules/apps-platform/hooks";
import { useBuildInClaude } from "./modules/apps-platform/build-in-claude";
import { QUERIES, teammatesQuery } from "./queries";
import { useQuery } from "./cache";
import { andList, productNames, titleOf } from "./shared/library-title";
import { SkeletonLines } from "./Skeleton";
import { RenameDialog } from "./Team";
import { Banner, Button, Dialog, Disclosure, EmptyState, Face, Input, LinkButton, Monogram, Section, Segmented, Select, faceProps, hueClass } from "./ui";
import "./hire.css";
import { cssVars, errText } from "./util.js";

type Kind = "all" | AddKind;
/** The teammate a ref or a module name stands for: the one it names, else its module's first not yet added. */
const teammateFor = (rows: TeammateRow[], ref: string) => rows.find((r) => r.ref === ref) ?? rows.find((r) => r.module === ref && !r.onTeam) ?? rows.find((r) => r.module === ref);
/** Which source a module or listing comes from: AidenHQ, the owner's own modules, or a marketplace. */
const sourceOf = (m: ModuleRow | undefined) => (m?.tier === "local" ? "yours" : m?.tier === "third-party" && m.source && "marketplace" in m.source ? m.source.marketplace : "aidenhq");

/** A repeating task looks like an app on its card, so it says so. */
const marked = (kind: AddKind) => (kind === "repeats" ? "Repeating task" : "");

type Card = { key: string; kind: Kind; source: string; text: string; rank: number; node: (i: number) => React.ReactNode };

export function AddBrowse({ entry, setup }: { entry?: string | undefined; setup?: string | undefined }) {
  const q = useQuery(QUERIES.modules);
  const sources = useQuery(QUERIES.marketplaces);
  const roster = useQuery(QUERIES.roster);
  const session = useQuery(QUERIES.session).data;
  const conns = useQuery(QUERIES.connections);
  const hires = useQuery(APP_QUERIES.teammateBuilds);
  const matesQ = useQuery(teammatesQuery);
  const mates = matesQ.data?.rows ?? (matesQ.error ? [] : null);
  const reload = () => Promise.all([q.reload(), sources.reload(), matesQ.reload()]);
  // Every add, install and source change is a settings revision: its receipt's Undo takes it back.
  const sw = useModuleSwitch(reload);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [source, setSource] = useState("all");
  const [open, setOpen] = useState<string | null>(entry ?? null);
  useEffect(() => setOpen(entry ?? null), [entry]);
  const [pane, setPane] = useState<{ mate: string } | { module: string } | null>(null);
  const [managing, setManaging] = useState(false);
  const [gone, setGone] = useState<string | null>(null);
  // The add just made: its receipt says what comes next (Connect, name the teammate).
  const [joined, setJoined] = useState<{ module: string; title: string; had: string[]; revision: string } | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const tiles = conns.data ? [...conns.data.tiles, ...conns.data.added] : [];
  const modules = q.data?.modules;
  const listings = q.data?.library ?? [];
  const products = (names: string[]) => productNames(names, tiles);
  const connected = new Set(tiles.filter((t) => t.view.state === "connected").map((t) => t.name));
  const waiting = (l: Listing) => (conns.data ? products(l.consent.needs.filter((n) => !connected.has(n))) : []);
  const target = open ? listings.find((l) => isEntry(l, open)) : undefined;
  // An `entry` that is already here (an installed add-on or a teammate) opens its details instead.
  const here = open && !target && mates && modules ? (teammateFor(mates, open) ? { mate: teammateFor(mates, open)!.ref } : modules.some((m) => m.name === open) ? { module: open } : null) : null;
  const missing = entry && q.data && mates && !listings.some((l) => isEntry(l, entry)) && !here && !teammateFor(mates, entry) && !modules?.some((m) => m.name === entry) && gone !== entry ? entry : null;
  const clearEntry = () => (setOpen(null), location.hash.includes("entry=") && location.replace("#/agents/add"));
  const add = (m: ModuleRow) => sw.turnOn(m, () => save(m));
  const save = async (m: ModuleRow) => {
    const had = (mates ?? []).filter((r) => r.module === m.name && r.onTeam).map((r) => r.ref);
    const revision = await sw.live.save(turnOnChanges(m));
    if (revision) setJoined({ module: m.name, title: m.title, had, revision });
  };
  const needle = search.trim().toLowerCase();
  const cards = useMemo(() => {
    const out: Card[] = [];
    for (const r of mates ?? []) {
      const mod = modules?.find((m) => m.name === r.module);
      out.push({ key: r.ref, kind: "agents", source: sourceOf(mod), rank: r.onTeam ? 2 : 0, text: `${r.name} ${r.job} ${r.does} ${r.sample} ${r.module} ${products(r.connections).join(" ")}`, node: (i) => <TeammateCard key={r.ref} row={r} i={i} marked={r.ref === setup} mod={mod} products={products} roster={roster.data?.roster ?? []} onAdd={add} onOpen={() => setPane({ mate: r.ref })} /> });
    }
    const teammateModules = new Set((mates ?? []).map((r) => r.module));
    for (const m of modules ?? []) {
      const kind = addKind(m.brings, m.tier === "official");
      if (m.on || teammateModules.has(m.name) || !kind) continue;
      const facts = [marked(kind), m.tier === "official" ? "" : publisher(m)];
      out.push({ key: `m:${m.name}`, kind, source: sourceOf(m), rank: 1, text: `${m.name} ${m.title} ${m.description}`, node: (i) => <AddonCard key={m.name} i={i} name={m.title} desc={m.description} facts={facts} onOpen={() => (location.hash = `#/agents/modules/${m.name}`)} action={<Button size="sm" onClick={() => add(m)}>Add</Button>} /> });
    }
    for (const l of listings) {
      const kind = addKind(l.consent.brings, false);
      if (!kind) continue;
      const facts = [marked(kind), marketName(l.marketplace), needsLine(products(l.consent.needs))];
      out.push({ key: `l:${l.marketplace}/${l.name}`, kind, source: l.marketplace, rank: 1, text: `${l.name} ${l.title} ${l.description}`, node: (i) => <AddonCard key={`${l.marketplace}/${l.name}`} i={i} name={l.title || titleOf(l.name)} desc={l.description} facts={facts} onOpen={() => setOpen(`${l.name}@${l.marketplace}`)} action={<Button size="sm" onClick={() => setOpen(`${l.name}@${l.marketplace}`)}>Install</Button>} /> });
    }
    return out.sort((a, b) => a.rank - b.rank);
  }, [mates, q.data, conns.data, roster.data, setup]);
  const markets = [...new Set([...listings.map((l) => l.marketplace), ...(sources.data?.marketplaces ?? []).map((m) => m.name)])].filter((m) => m !== "aidenhq").sort();
  // A kind with nothing in it is not offered.
  const kinds = ADD_KINDS.filter((k) => cards.some((c) => c.kind === k));
  // A filter whose last card just left reads as Everything.
  const picked = kinds.find((k) => k === kind) ?? "all";
  const shown = cards.filter((c) => (picked === "all" || c.kind === picked) && (source === "all" || c.source === source) && (!needle || c.text.toLowerCase().includes(needle)));
  if (!q.data || !mates)
    return q.error ? <EmptyState action={<Button variant="primary" onClick={() => void q.reload()}>Try again</Button>}><strong>Couldn't load what you can add.</strong> {q.error}</EmptyState> : <SkeletonLines lines={6} />;
  const building = openBuilds((roster.data?.roster ?? []).map((a) => ({ name: a.key })), hires.data?.builds ?? []).sort((x, y) => Number(!!needsYou(y)) - Number(!!needsYou(x)) || y.updated_at - x.updated_at);
  // The add's banner speaks for its own revision: a later save (a rename, another add) has its own receipt and Undo.
  const added = joined && sw.live.receipt?.revision === joined.revision ? joined : null;
  const mate = added ? mates.find((r) => r.module === added.module && r.onTeam && !added.had.includes(r.ref)) : undefined;
  const person = mate && roster.data?.roster.find((a) => a.key === mate.key);
  const first = (mate?.connections ?? []).map((n) => tiles.find((t) => t.name === n)).find(Boolean);
  const sourceCount = sources.data?.marketplaces.length ?? 0;
  return (
    <>
      {q.data.problems.map((p) => <Banner key={p} tone="warn">{p}</Banner>)}
      {missing && <Banner tone="warn" action={<Button size="sm" variant="quiet" onClick={() => setGone(missing)}>Dismiss</Button>}>Nothing called {missing} can be added.</Banner>}
      {added && (
        <div className="receipt" role="status">
          {mate && <Face seed={mate.key} {...faceProps(mate.face)} size={32} label={mate.name} />}
          <span>
            <b>{mate ? `${mate.name} joined your team.` : `${added.title} is on.`}</b>{" "}
            {mate?.connections.length ? `Connect ${andList(products(mate.connections))} so ${mate.name} can start.` : !mate ? <a href="#/connections">Connect what it needs.</a> : null}
          </span>
          <span className="describe-row">
            {first ? actionOf(first, true) : mate?.connections.length ? <LinkButton size="sm" variant="primary" href="#/connections">Connect</LinkButton> : mate && <LinkButton size="sm" variant="primary" href={`#/agents/t/${mate.key}`}>Open {mate.name}</LinkButton>}
            {person && <Button size="sm" onClick={() => setNaming(person.key)}>Give {person.name} a name</Button>}
            <Button size="sm" variant="quiet" disabled={sw.live.busy} onClick={() => void sw.live.undo()}>Undo</Button>
          </span>
        </div>
      )}
      {!added && <SavedReceipt live={sw.live} />}
      {added && sw.live.error && <p className="offline" role="alert">{sw.live.error}</p>}
      {building.length > 0 && (
        <Section title="Being built" count={building.length}>
          <div className="apps-cards">{building.map((b) => <BuildCard key={b.name} b={b} href={`#/agents/m/apps/hire/${b.name}`} />)}</div>
        </Section>
      )}
      <DescribeBar />
      <div className="tools-row one">
        <Input type="search" placeholder="Search agents or apps" aria-label="Search what you can add" value={search} onChange={(e) => setSearch(e.target.value)} />
        {kinds.length > 1 && <Segmented label="Kind" value={picked} onChange={setKind} options={[["all", "Everything"], ...kinds.map((k) => [k, KINDS_WORD[k]] as const)]} />}
        <span className="src">
          <Select aria-label="Source" value={source} onChange={setSource} options={[["all", "All sources"], ["aidenhq", "AidenHQ"], ...((modules ?? []).some((m) => m.tier === "local") ? [["yours", "Yours"] as const] : []), ...markets.map((m) => [m, marketName(m)] as const)]} />
        </span>
      </div>
      {shown.length ? (
        <div className="team-grid">{shown.map((c, i) => c.node(i))}</div>
      ) : (
        <EmptyState action={needle || picked !== "all" || source !== "all" ? <Button onClick={() => (setSearch(""), setKind("all"), setSource("all"))}>Clear filters</Button> : undefined}>
          {needle ? <strong>Nothing matches "{search.trim()}".</strong> : <><strong>Nothing more to add.</strong> New listings show here when a source adds one.</>}
        </EmptyState>
      )}
      <p className="muted add-foot-line">
        From AidenHQ{sourceCount ? ` and ${sourceCount} source${sourceCount === 1 ? "" : "s"} you added` : ""}.{" "}
        <button type="button" className="link-btn" aria-expanded={managing} onClick={() => setManaging(!managing)}>Manage sources</button>
      </p>
      {managing && <Marketplaces rows={sources.data?.marketplaces} error={sources.error} live={sw.live} />}
      <InstallDialog target={target} waiting={target ? waiting(target) : []} reload={q.reload} onInstalled={sw.live.adopt} onClose={clearEntry} />
      {sw.dialog}
      <TeammatePane pane={pane ?? here} mates={mates} mods={modules ?? []} tiles={tiles} owner={session?.role !== "member"} onClose={() => (setPane(null), here && clearEntry())} onAdd={add} />
      {naming && roster.data?.roster.some((a) => a.key === naming) && (
        <RenameDialog hire agent={roster.data.roster.find((a) => a.key === naming)!} roster={roster.data.roster} live={sw.live} open onClose={() => setNaming(null)} />
      )}
    </>
  );
}

const needsLine = (names: string[]) => (names.length ? `Needs ${andList(names)}` : "");
/** What a card says under its name: what it does, then what a reader should know before adding it (its source, what it needs). */
function Says({ text, facts }: { text: string; facts: string[] }) {
  const more = facts.filter(Boolean).join(" · ");
  return text || more ? <p className="ui-tile-desc">{text} {more && <span className="add-facts">{more}</span>}</p> : null;
}

/** A card of a module or a listing: its name opens its details, one press adds it. */
function AddonCard({ i, name, desc, facts, action, onOpen }: { i: number; name: string; desc: string; facts: string[]; action: React.ReactNode; onOpen: () => void }) {
  return (
    <article className={`ui-tile mate-tile add-tile enter ${hueClass(name)}`} style={cssVars({ "--i": Math.min(i, 12) })}>
      <div className="ui-tile-head">
        <Monogram name={name} size={36} />
        <h3 className="ui-tile-title"><button type="button" onClick={onOpen}>{name}</button></h3>
        <span className="ui-tile-action">{action}</span>
      </div>
      <Says text={desc} facts={facts} />
    </article>
  );
}

/**
 * One teammate. Not on the team: Add turns its add-on on. On the team: Connect while it still needs a connection, else Open,
 * and Start while its routines (or its helpers') are paused.
 */
// A module that says no plain line still shows its sample, marked so nothing reads as having happened.
const aboutTeammate = (r: TeammateRow) => r.does || (r.sample ? `Example: ${r.sample}` : "");

function TeammateCard({ row, i, marked, mod, products, roster, onAdd, onOpen }: { row: TeammateRow; i: number; marked: boolean; mod?: ModuleRow | undefined; products: (names: string[]) => string[]; roster: RosterAgent[]; onAdd: (m: ModuleRow) => void; onOpen: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const start = async () => {
    setBusy(true);
    try {
      const r = await agentsApi.start(row.ref);
      setStarted(true);
      setNote(r.resumed ? `${row.name} is set up: ${r.resumed === 1 ? "one repeating task" : `${r.resumed} repeating tasks`} resumed.` : `${row.name} is set up.`);
    } catch (e) {
      setNote(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const needs = row.onTeam && row.connections.length > 0;
  const paused = row.onTeam && roster.some((a) => (a.key === row.key || row.staff.includes(a.key)) && a.schedules.some((s) => s.paused));
  const facts = [needsLine(products(row.connections)), paused && !needs ? "Repeating tasks paused" : ""];
  return (
    <article className={`ui-tile mate-tile add-tile enter ${hueClass(row.key)}${marked ? " ui-tile-needs" : ""}`} style={cssVars({ "--i": Math.min(i, 12) })} data-ref={row.ref}>
      <div className="ui-tile-head">
        <Face seed={row.key} {...faceProps(row.face)} size={36} label={row.name} />
        <h3 className="ui-tile-title"><button type="button" onClick={onOpen}>{row.name} <span className="job">{row.job}</span></button></h3>
        <span className="ui-tile-action">
          {!row.onTeam ? (
            mod ? <Button size="sm" onClick={() => onAdd(mod)}>Add</Button> : <LinkButton size="sm" href={`#/agents/add?entry=${encodeURIComponent(row.module)}`}>Add</LinkButton>
          ) : needs ? (
            <LinkButton size="sm" href="#/connections">Connect</LinkButton>
          ) : (
            <>
              <LinkButton size="sm" variant="quiet" href={`#/agents/t/${row.key}`}>Open</LinkButton>
              {paused && <Button size="sm" disabled={busy} title="Resumes its paused repeating tasks" onClick={() => void start()}>{busy ? "Starting…" : "Start"}</Button>}
            </>
          )}
        </span>
      </div>
      <Says text={aboutTeammate(row)} facts={facts} />
      {note && <p className="add-note" role="status">{note}</p>}
      {started && <FirstLook row={row} />}
    </article>
  );
}

const FRONT = "chief-of-staff";
/**
 * The page's one primary action: a job in a sentence, sent to the chief of staff as the owner's message in a chat that opens here. It
 * checks the team, makes an agent that reads and reports at once, and brings in the Agent Architect for more. Without it on the roster
 * the bar says where to turn it on.
 */
function DescribeBar() {
  // The roster follows module and agent changes, so turning it on from this page enables the bar.
  const roster = useQuery(QUERIES.roster);
  const front = roster.data?.roster.find((a) => a.key === FRONT);
  const name = front?.name ?? "Aiden";
  const ready = roster.data ? !!front && front.state !== "paused" : roster.error ? false : null;
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requests = useRef(sendRequests());
  const claude = useBuildInClaude("teammate");
  const job = text.trim();
  const ask = async () => {
    if (!job || busy || !ready) return;
    setBusy(true);
    setError("");
    const words = `New agent: ${job}`;
    const at = location.hash;
    try {
      const { task } = await chatApi.start(FRONT, words, requests.current.idFor(words));
      requests.current.landed();
      setText("");
      // The owner may have moved on while it was sent: the panel opens only over the page that asked.
      if (location.hash === at) openAsk({ chat: task });
    } catch (e) {
      setError(`Couldn't ask ${name}: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="describe ui-card" onSubmit={(e) => (e.preventDefault(), void ask())}>
      <div className="describe-head">
        <label htmlFor="hire-describe">Describe who you need</label>
        {ready === false ? (
          <p>{name} makes new agents, and is off. <a href={front ? `#/agents/all/${FRONT}` : "#/agents/add?view=installed"}>Turn {name} on</a>.</p>
        ) : (
          <p>An agent that reads and reports is ready in about a minute. For more than that, you design it together first.</p>
        )}
      </div>
      <div className="describe-row">
        <textarea
          id="hire-describe" className="ui-input" rows={1} placeholder="Tell me every morning which tickets nobody picked up" value={text} disabled={ready === false}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void ask(); } }}
        />
        <Button type="submit" variant="primary" disabled={!job || busy || !ready}>{busy ? "Asking…" : `Ask ${name}`}</Button>
        <Button type="button" variant="quiet" title="Copies a prompt for your own Claude Code or Codex session; the agent lands here when it is done" onClick={() => void claude.start(job)}>Build it in Claude Code instead</Button>
      </div>
      {claude.panel}
      {error && <p className="hire-bar-error" role="alert">{error}</p>}
    </form>
  );
}

/**
 * The detail pane of a teammate (or a module that brings one): what it does, a sample of its work, what it needs turned on and
 * connected, then the one action. A connection with a sign-in connects here; any other opens its page on Connections.
 * Only the owner hires; the pane says so rather than offering a button that would be refused.
 */
function TeammatePane({ pane, mates, mods, tiles, owner, onClose, onAdd }: { pane: { mate: string } | { module: string } | null; mates: TeammateRow[]; mods: ModuleRow[]; tiles: ConnectionTile[]; owner: boolean; onClose: () => void; onAdd: (m: ModuleRow) => void }) {
  const row = pane && "mate" in pane ? mates.find((r) => r.ref === pane.mate) : undefined;
  const mod = pane ? mods.find((m) => m.name === ("mate" in pane ? row?.module : pane.module)) : undefined;
  const title = row ? `${row.name} · ${row.job}` : mod?.title ?? "";
  const known = (row?.connections ?? []).filter((n) => tiles.some((t) => t.name === n));
  const needs = known.length ? known : (row?.connections ?? []);
  return (
    <Dialog
      open={!!pane && !!(row || mod)}
      onClose={onClose}
      title={title}
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>Close</Button>
          {row?.onTeam ? <LinkButton variant="primary" href={`#/agents/t/${row.key}`}>Open {row.name}</LinkButton> : mod && owner ? <Button variant="primary" onClick={() => (onAdd(mod), onClose())}>{row ? `Add ${row.name}` : `Set up ${mod.title}`}</Button> : null}
        </>
      }
    >
      {row && (
        <div className="hire-pane-who">
          <Face seed={row.key} {...faceProps(row.face)} size={56} label={row.name} />
          <p>{row.does || mod?.description}{row.sample && <span className="hire-pane-note">Example: {row.sample}</span>}</p>
        </div>
      )}
      {!row && mod && <p>{mod.description}</p>}
      {mod?.turnOn?.also.length ? <p className="hire-pane-note">Also turns on {andList(mod.turnOn.also.map((n) => n.title))}.</p> : null}
      {row && row.staff.length > 0 && <p className="hire-pane-note">Behind the scenes: {row.staff.map(titleOf).join(", ")}.</p>}
      {needs.length > 0 && (
        <section className="hire-pane-needs" aria-label="What it needs">
          <h4>Connect what it needs</h4>
          <ul>
            {needs.map((n) => {
              const t = tiles.find((x) => x.name === n);
              return (
                <li key={n}>
                  <span>{t?.title ?? titleOf(n)}</span>
                  {(t && actionOf(t)) ?? <LinkButton size="sm" href="#/connections">Set up</LinkButton>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {row && (
        <Disclosure summary="Advanced">
          <dl className="hire-facts">
            <dt>Code name</dt>
            <dd><code>{row.module}</code></dd>
            <dt>Turns on</dt>
            <dd>{mod?.requires.length ? mod.requires.join(", ") : "nothing else"}</dd>
            <dt>Connects</dt>
            <dd>{row.connections.length ? productNames(row.connections, tiles).join(", ") : "nothing more"}</dd>
            {mod && (
              <>
                <dt>Source</dt>
                <dd>{publisher(mod) || "Built in"}</dd>
              </>
            )}
          </dl>
        </Disclosure>
      )}
      {!owner && <p className="hire-pane-note" role="note">Only the owner can add agents.</p>}
    </Dialog>
  );
}
