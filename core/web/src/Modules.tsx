// Agents › Modules (#/agents/modules): the installed modules as tiles with one search. Turning one on or off is live, with Undo.
// What else can be added is the Library's (Library.tsx); connecting what a module needs is the Connections door.
import { useState } from "react";
import { actionOf } from "./Connections";
import { useEvents } from "./events";
import type { ModuleRow } from "./kernel-modules";
import { AdvisoryBanner, ModuleStatus, moduleState, publisher, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { QueryPage } from "./QueryPage";
import { Banner, EmptyState, PageHeader, Section, Tile, TileGrid } from "./ui";
import "./modules.css";

export function ModulesView({ onSignIn }: { onSignIn: () => void }) {
  const q = useQuery(QUERIES.modules, onSignIn);
  useEvents(["settings", "fleet"], q.reload);
  const sw = useModuleSwitch(q.reload, onSignIn);
  // What a module's connections ask of the owner (Set up, Connect, Reconnect, finish pairing), read from the Connections door's tiles.
  const conns = useQuery(QUERIES.connections, onSignIn);
  useEvents(["connections"], conns.reload);
  const askOf = (name: string) => {
    const tiles = [...(conns.data?.tiles ?? []), ...(conns.data?.added ?? [])].filter((t) => t.module === name);
    const t = tiles.find((x) => x.view.state !== "connected" && x.view.action && x.view.state !== "disabled");
    if (t) return actionOf(t);
    const p = tiles.find((x) => x.pairing && !x.pairing.paired);
    return p ? <a className="btn sm" href={`#/connections/setup/${name}?pair=${p.pairing!.connection}`}>Finish pairing</a> : undefined;
  };
  const [search, setSearch] = useState("");
  const header = <PageHeader title="Modules" sub="Each module brings agents, connections and pages. Turn one off and its agents stop; turn it on and they resume." actions={<a className="btn" href="#/agents/library">Browse the library</a>} />;
  const rank = (m: ModuleRow) => (m.advisories.length ? 0 : m.why ? 1 : m.on && !m.running ? 2 : m.newer ? 3 : m.on ? 4 : 5);
  const needle = search.trim().toLowerCase();
  return (
    <QueryPage q={q} what="modules" label="Modules" className="mods" header={header}>
      {({ modules, problems }) => {
        const shown = modules.filter((m) => !needle || `${m.title} ${m.name} ${m.description}`.toLowerCase().includes(needle)).sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
        return (
          <>
            {problems.map((p) => <Banner key={p} tone="warn">{p}</Banner>)}
            {modules.flatMap((m) => m.advisories.map((a) => <AdvisoryBanner key={`${m.name}:${a.id}`} m={m} a={a} />))}
            {modules.some((m) => m.newer) && (
              <Banner tone="info">
                A newer version is available for {modules.filter((m) => m.newer).map((m, i, all) => <span key={m.name}>{i > 0 && (i === all.length - 1 ? " and " : ", ")}<a href={`#/agents/modules/${m.name}`}>{m.title}</a></span>)}. Open one to review and update it.
              </Banner>
            )}
            <div className="mods-bar">
              <input className="mods-search" type="search" placeholder="Search modules" aria-label="Search modules" value={search} onChange={(e) => setSearch(e.target.value)} />
              <SavedReceipt live={sw.live} />
            </div>
            {shown.length ? (
              <Section title="Installed" count={shown.length}>
                <TileGrid>
                  {shown.map((m) => (
                    <Tile
                      key={m.name}
                      href={`#/agents/modules/${m.name}`}
                      name={m.title}
                      title={m.title}
                      status={<ModuleStatus s={moduleState(m)} />}
                      tone={m.why || m.advisories.length ? "failed" : undefined}
                      foot={m.advisories.length ? "Security advisory: open it" : m.why ? <span title={m.why}>Open it to see why</span> : m.newer ? "Update available" : m.tier !== "official" ? publisher(m) : undefined}
                      facts={m.on && askOf(m.name) ? <span className="mods-ask">{askOf(m.name)}</span> : m.on && m.neededBy.length > 0 ? <span title={m.neededBy.join(", ")}>Needed by {m.neededBy.length === 1 ? m.neededBy[0] : `${m.neededBy.length} modules`}</span> : undefined}
                      action={m.why ? <a className="btn" href={`#/agents/modules/${m.name}`}>Review fix</a> : sw.switchFor(m)}
                    >
                      {m.description}
                    </Tile>
                  ))}
                </TileGrid>
              </Section>
            ) : needle ? (
              <EmptyState action={<button className="btn" onClick={() => setSearch("")}>Clear search</button>}><strong>Nothing matches "{search.trim()}".</strong></EmptyState>
            ) : (
              <EmptyState action={<a className="btn" href="#/agents/library">Browse the library</a>}><strong>No modules yet.</strong> Add one from the library to give your agents something to do.</EmptyState>
            )}
            {sw.dialog}
          </>
        );
      }}
    </QueryPage>
  );
}
