// Agents › Modules (#/agents/modules): the installed modules as tiles with one search. Turning one on or off is live, with Undo.
// What else can be added is the Library's (Library.tsx); connecting what a module needs is the Connections door.
import { useState } from "react";
import { useEvents } from "./events";
import type { ModuleRow } from "./kernel-modules";
import { ModuleStatus, moduleState, publisher, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { QueryPage } from "./QueryPage";
import { Banner, EmptyState, PageHeader, Section, Tile, TileGrid } from "./ui";
import "./modules.css";

export function ModulesView({ onSignIn }: { onSignIn: () => void }) {
  const q = useQuery(QUERIES.modules, onSignIn);
  useEvents(["settings", "fleet"], q.reload);
  const sw = useModuleSwitch(q.reload, onSignIn);
  const [search, setSearch] = useState("");
  const header = <PageHeader title="Modules" sub="Each module brings agents, connections and pages. Turn one off and its agents stop; turn it on and they resume." actions={<a className="btn" href="#/agents/library">Browse the library</a>} />;
  const rank = (m: ModuleRow) => (m.why ? 0 : m.on && !m.running ? 1 : m.on ? 2 : 3);
  const needle = search.trim().toLowerCase();
  return (
    <QueryPage q={q} what="modules" label="Modules" className="mods" header={header}>
      {({ modules, problems }) => {
        const shown = modules.filter((m) => !needle || `${m.title} ${m.name} ${m.description}`.toLowerCase().includes(needle)).sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
        return (
          <>
            {problems.map((p) => <Banner key={p} tone="warn">{p}</Banner>)}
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
                      tone={m.why ? "failed" : undefined}
                      foot={m.why ? <span title={m.why}>Open it to see why</span> : m.tier !== "official" ? publisher(m) : undefined}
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
