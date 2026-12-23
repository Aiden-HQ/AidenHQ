// Add › Installed: one row per add-on on this server. The name opens its detail page; the row says what is wrong or missing and
// offers the press that fixes it; the switch turns it on or off live, with Undo. "Features to set up" keeps the add-ons that add a
// page to the sidebar and aren't set up yet.
import { useState, type ReactNode } from "react";
import { ADDON_STATE, NEEDS_YOU, WORK_STATE } from "../../sdk/src/state-names";
import { actionOf } from "./Connections";
import type { ModuleRow } from "./kernel-modules";
import { AdvisoryBanner, publisher, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt } from "./live-save";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { Banner, Button, EmptyState, LinkButton, Monogram, Segmented, StatusDot, type StatusTone } from "./ui";

export function AddInstalled({ features }: { features: boolean }) {
  const q = useQuery(QUERIES.modules);
  const pages = useQuery(QUERIES.pages).data?.pages;
  // What a module's connections ask of the owner (Set up, Connect, Reconnect, finish pairing), read from the Connections door's tiles.
  const conns = useQuery(QUERIES.connections);
  const sw = useModuleSwitch(() => Promise.all([q.reload(), conns.reload()]));
  const [search, setSearch] = useState("");
  if (!q.data) return q.error ? <EmptyState action={<Button variant="primary" onClick={() => void q.reload()}>Try again</Button>}><strong>Couldn't load your add-ons.</strong> {q.error}</EmptyState> : <SkeletonLines lines={6} />;
  const { modules, problems } = q.data;
  /** A feature that isn't in the sidebar: off, or on with something it needs not connected. */
  const toSetUp = (m: ModuleRow) => m.feature && !(m.on && (!pages || pages.some((p) => p.module === m.name && p.ready)));
  const askOf = (m: ModuleRow) => {
    if (!m.on) return undefined;
    // It may wait on a connection of an add-on it requires: its own come first. An optional extra of those asks nothing here.
    const all = [...(conns.data?.tiles ?? []), ...(conns.data?.added ?? [])];
    const tiles = [m.name, ...m.requires].flatMap((n) => all.filter((t) => t.module === n && (n === m.name || !t.optional)));
    const t = tiles.find((x) => x.view.state !== "connected" && x.view.action && x.view.state !== "disabled");
    if (t) return { state: t.view.state === "not_connected" ? WORK_STATE.notSetUp : t.view.label, action: actionOf(t) };
    const p = tiles.find((x) => x.pairing && !x.pairing.paired);
    return p ? { state: WORK_STATE.notSetUp, action: <LinkButton size="sm" href={`#/connections/setup/${p.module}?pair=${p.pairing!.connection}`}>Finish pairing</LinkButton> } : undefined;
  };
  const stateOf = (m: ModuleRow): { tone?: StatusTone; word?: string; action?: ReactNode } => {
    const detail = `#/agents/modules/${m.name}`;
    if (m.advisories.length) return { tone: "needs", word: NEEDS_YOU, action: <LinkButton size="sm" variant="primary" href={detail}>Review security fix</LinkButton> };
    if (m.why) return { tone: "failed", word: ADDON_STATE.cantRun, action: <LinkButton size="sm" href={detail}>Review fix</LinkButton> };
    if (!m.on) return { tone: "done", word: m.running ? "Turning off" : ADDON_STATE.off };
    const ask = askOf(m);
    if (ask) return { tone: "idle", word: ask.state, action: ask.action };
    if (!m.running) return { tone: "needs", word: "Starting or stopped" };
    if (m.newer) return { action: <a className="quiet-link" href={detail}>{ADDON_STATE.updateAvailable}</a> };
    if (toSetUp(m)) return { tone: "idle", word: WORK_STATE.notSetUp, action: <LinkButton size="sm" href={detail}>Set up</LinkButton> };
    return {};
  };
  const rank = (m: ModuleRow) => (m.advisories.length ? 0 : m.why ? 1 : m.on && !m.running ? 2 : m.newer ? 3 : m.on ? 4 : 5);
  const needle = search.trim().toLowerCase();
  const shown = modules
    .filter((m) => (!features || toSetUp(m)) && (!needle || `${m.title} ${m.name} ${m.description}`.toLowerCase().includes(needle)))
    .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
  const newer = modules.filter((m) => m.newer);
  return (
    <>
      {problems.map((p) => <Banner key={p} tone="warn">{p}</Banner>)}
      {modules.flatMap((m) => m.advisories.map((a) => <AdvisoryBanner key={`${m.name}:${a.id}`} m={m} a={a} />))}
      {newer.length > 0 && (
        <Banner tone="info">
          A newer version is available for {newer.map((m, i) => <span key={m.name}>{i > 0 && (i === newer.length - 1 ? " and " : ", ")}<a href={`#/agents/modules/${m.name}`}>{m.title}</a></span>)}. Open one to review and update it.
        </Banner>
      )}
      <div className="tools-row">
        <input className="mods-search" type="search" placeholder="Search what you have" aria-label="Search installed" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Segmented label="Show" value={features ? "features" : "all"} onChange={(v) => (location.hash = v === "features" ? "#/agents/add?view=installed&show=features" : "#/agents/add?view=installed")} options={[["all", "Everything"], ["features", "Features to set up"]]} />
        <SavedReceipt live={sw.live} />
      </div>
      {features && shown.length > 0 && <p className="muted add-note">Each one appears in the sidebar once it is set up.</p>}
      {shown.length ? (
        <ul className="list-card installed">
          {shown.map((m) => {
            const s = stateOf(m);
            return (
              <li key={m.name}>
                <Monogram name={m.title} />
                <span className="li-text">
                  <b><a className="row-link" href={`#/agents/modules/${m.name}`}>{m.title} <span aria-hidden="true">›</span></a></b>
                  <span>{m.description}{m.tier !== "official" && ` · ${publisher(m)}`}</span>
                </span>
                <span className="li-acts">
                  {s.word && <StatusDot tone={s.tone ?? "idle"}>{s.word}</StatusDot>}
                  {s.action}
                  {sw.switchFor(m)}
                </span>
              </li>
            );
          })}
        </ul>
      ) : needle ? (
        <EmptyState action={<Button onClick={() => setSearch("")}>Clear search</Button>}><strong>Nothing matches "{search.trim()}".</strong></EmptyState>
      ) : features ? (
        <EmptyState action={<LinkButton href="#/agents/add?view=installed">Show everything</LinkButton>}><strong>Every feature is set up.</strong></EmptyState>
      ) : (
        <EmptyState action={<LinkButton href="#/agents/add">Browse</LinkButton>}><strong>No add-ons yet.</strong> Add one to give your agents something to do.</EmptyState>
      )}
      {sw.dialog}
    </>
  );
}
