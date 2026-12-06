// Hiring (#/team/hire): every teammate the catalog lists, official modules and every installed marketplace's (third-party
// listings included), in two groups (On your team, with each one's state and Open or Connect; Available to add, with Add),
// filtered per marketplace and by area. Nobody on the team is left out. Add sets one up in the
// detail pane (TeammateSetup, with its name step). Describing a teammate you want built lives on Team (its hire bar).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { SignInRequired, api } from "./api";
import { RowFace, TeammateSetup, TrialResult, quoted } from "./TeammateSetup";
import { Bone } from "./Skeleton";
import type { HireRow, TeammatesList, TrialView } from "./types";
import { Button, DetailPane, Disclosure, EmptyState, Input, LinkButton, Page, PageHeader, Segmented, StatusDot, Tag } from "./ui";
import "./hire.css";

/** The marketplace's display name: "AidenHQ" for the official one. */
const market = (m: string) => (m === "aidenhq" ? "AidenHQ" : m.replace(/(^|-)([a-z])/g, (_, d: string, c: string) => `${d ? " " : ""}${c.toUpperCase()}`));
const words = (r: HireRow) => [r.name, r.job, r.description, r.module, r.department, ...r.connections, ...r.requires].join(" ").toLowerCase();

/** `owner`: only the instance owner starts a teammate (the board refuses anyone else), so an invited admin is told who can. */
export function Hire({ setup, install, owner, onSignIn }: { setup?: string; install?: string; owner: boolean; onSignIn: () => void }) {
  const [data, setData] = useState<TeammatesList | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => api.teammates().then(setData, (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message))), [onSignIn]);
  useEffect(() => void load(), [load]);
  if (!data)
    return (
      <Page className="hire" label="Hire a teammate">
        <PageHeader title="Hire a teammate" sub="Each teammate does one job well." />
        {error ? <EmptyState>Couldn't load teammates: {error}</EmptyState> : <div className="hire-grid" aria-busy="true">{[0, 1, 2, 3, 4, 5].map((i) => <Bone key={i} h={212} className="hire-bone" />)}</div>}
      </Page>
    );
  return <Browse data={data} setup={setup} install={install} owner={owner} reload={load} onSignIn={onSignIn} />;
}

type Show = "all" | `m:${string}`;

function Browse({ data, setup, install, owner, reload, onSignIn }: { data: TeammatesList; setup?: string; install?: string; owner: boolean; reload: () => void; onSignIn: () => void }) {
  const rows = data.rows;
  const [q, setQ] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [area, setArea] = useState("all");
  // The pane's teammate: ?setup=<ref> or ?install=<id> opens it; Hire on a card too.
  const [open, setOpen] = useState<string | null>(() => rows.find((r) => r.ref === setup || (install && r.id === install))?.ref ?? null);
  const markets = [...new Set(rows.map((r) => r.marketplace))].sort((a, b) => Number(b === "aidenhq") - Number(a === "aidenhq") || a.localeCompare(b));
  const areas = [...new Set(rows.map((r) => r.department))].sort();
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.filter((r) => (show === "all" || `m:${r.marketplace}` === show) && (area === "all" || r.department === area) && (!t || words(r).includes(t)));
  }, [rows, q, show, area]);
  const groups = [
    { id: "team", title: "On your team", rows: shown.filter((r) => r.onTeam) },
    { id: "available", title: "Available to add", rows: shown.filter((r) => !r.onTeam) },
  ].filter((g) => g.rows.length);
  const row = rows.find((r) => r.ref === open);
  // Where the pane sits above the grid, bring it into view.
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => void (open && matchMedia("(max-width: 1099px)").matches && body.current?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })), [open]);
  const thirdParty = markets.some((m) => m !== "aidenhq");
  return (
    <Page className="hire" label="Hire a teammate">
      <PageHeader
        title="Hire a teammate"
        sub={<>Each teammate does one job well. Need one that isn't listed? <a className="hire-link" href="#/team">Describe it on Team</a>.</>}
        actions={<a className="hire-link" href="#/team/modules">Browse raw modules <span aria-hidden>→</span></a>}
      />
      <div className="hire-controls">
        <label className="hire-search">
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden><path d="M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM10.6 10.6 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          <Input type="search" placeholder="Search by job, name or tool" aria-label="Search teammates" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <span className="hire-filter">
          <span className="hire-filter-label">Show</span>
          <Segmented<Show> label="Show" value={show} onChange={setShow} options={[["all", "All"], ...markets.map((m) => [`m:${m}`, market(m)] as const)]} />
        </span>
        {areas.length > 1 && (
          <span className="hire-filter">
            <span className="hire-filter-label">Area</span>
            <Segmented label="Area" value={area} onChange={setArea} options={[["all", "All"], ...areas.map((a) => [a, a] as const)]} />
          </span>
        )}
      </div>
      <div ref={body} className={`hire-body${row ? " paned" : ""}`}>
        {groups.length ? (
          <div className="hire-groups">
            {groups.map((g, gi) => (
              <section key={g.id} className="hire-group" aria-label={g.title}>
                <h2 className="hire-group-title">{g.title} <span className="hire-group-count">{g.rows.length}</span></h2>
                <div className="hire-grid">
                  {g.rows.map((r, i) => (
                    <article key={r.ref} className={`hire-card ui-card lift enter${r.ref === open ? " on" : ""}`} style={{ "--i": Math.min(i + gi * 4, 12) } as CSSProperties}>
                      <div className="hire-card-head">
                        <RowFace row={r} size={48} />
                        <div className="hire-card-who">
                          <h3><b>{r.name}</b> · {r.job}</h3>
                          <span className="hire-card-market">{market(r.marketplace)} marketplace{r.department ? ` · ${r.department}` : ""}</span>
                        </div>
                      </div>
                      <p className="hire-card-desc">{r.description}</p>
                      <Disclosure summary="Advanced">
                        <dl className="hire-adv">
                          <dt>Module</dt>
                          <dd><code>{r.id}</code></dd>
                          {r.requires.length > 0 && (<><dt>Turns on</dt><dd>{r.requires.join(", ")}</dd></>)}
                          {r.connections.length > 0 && (<><dt>Connects</dt><dd>{r.connections.join(", ")}</dd></>)}
                          {r.browse && (<><dt>Source</dt><dd>Listed by {market(r.marketplace)}; reviewed when installed</dd></>)}
                        </dl>
                      </Disclosure>
                      <div className="hire-card-foot">
                        {r.onTeam ? <StatusDot tone={r.connections.length || r.pending ? "needs" : "ok"}>{r.connections.length ? "Needs a connection" : r.pending ? "Setup unfinished" : "Ready"}</StatusDot> : <Tag>Not added</Tag>}
                        {r.onTeam ? (
                          r.connections.length || r.pending ? <Button size="sm" className="press" onClick={() => setOpen(r.ref)}>{r.connections.length ? "Connect" : "Finish setup"}</Button> : <LinkButton size="sm" href={`#/team/${r.key}`}>Open</LinkButton>
                        ) : (
                          <Button size="sm" className="press" onClick={() => setOpen(r.ref)}>Add</Button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            ))}
          </div>
        ) : (
          <EmptyState action={!thirdParty ? <LinkButton size="sm" href="#/team/modules">Add a marketplace</LinkButton> : <LinkButton size="sm" href="#/team">Describe a teammate on Team</LinkButton>}>
            {q ? `Nothing matches “${q}”.` : "Nobody here matches."}
          </EmptyState>
        )}
        {row && (
          <DetailPane open title={row.onTeam ? `Set up ${row.name}` : `Add ${row.name}`} onClose={() => (setOpen(null), location.hash.includes("?") && location.replace("#/agents/hire"))}>
            <HirePane key={row.ref} row={row} owner={owner} onSignIn={onSignIn} onHired={reload} />
          </DetailPane>
        )}
      </div>
    </Page>
  );
}

/**
 * The detail pane: who it is, then TeammateSetup with its name step; done, the trial's result and the way to them. A link only
 * selects the teammate: nothing is filed or started until the owner clicks Hire or Set up.
 */
function HirePane({ row, owner, onSignIn, onHired }: { row: HireRow; owner: boolean; onSignIn: () => void; onHired: () => void }) {
  const [trial, setTrial] = useState<TrialView | null>(null);
  const [go, setGo] = useState(false);
  return (
    <div className="hire-pane">
      <div className="hire-pane-who">
        <RowFace row={row} size={64} />
        <div>
          <h3><b>{row.name}</b> · {row.job}</h3>
          <p>{row.description}</p>
        </div>
      </div>
      {row.sample && <blockquote className="wl-quote">{quoted(row.sample)}</blockquote>}
      {!owner ? (
        <p className="hire-pane-note">Only the owner of this instance can hire a teammate. Ask them to set up {row.name}.</p>
      ) : !go ? (
        <>
          <p className="hire-pane-note">
            {row.browse ? `From ${market(row.marketplace)}: its module is reviewed when it is installed. ` : ""}
            {row.requires.length ? `Turns on ${row.requires.join(", ")} with it. ` : ""}
            {row.connections.length ? "You connect what it needs next; read-only until you say otherwise." : "Nothing to connect."}
          </p>
          <Button variant="primary" className="press" onClick={() => setGo(true)}>{row.onTeam ? `Set up ${row.name}` : `Add ${row.name}`}</Button>
        </>
      ) : (
        <TeammateSetup row={row} nameStep onDone={(r) => (setTrial(r.trial), onHired())} onSignIn={onSignIn} />
      )}
      {trial && (
        <>
          <TrialResult row={row} trial={trial} />
          <LinkButton variant="primary" href={`#/team/${row.key}`}>Open {row.name}</LinkButton>
        </>
      )}
    </div>
  );
}
