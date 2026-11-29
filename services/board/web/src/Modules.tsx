// The Modules page (#/team/modules, and the same list on Settings > Modules): the installed modules as tiles, one search over
// them, and Marketplaces (where modules come from) one click away. What else can be added is the Library's (Library.tsx).
import { useEffect, useMemo, useState } from "react";
import { SignInRequired, api } from "./api";
import { Marketplaces } from "./Marketplaces";
import { LockIcon, ModuleFacts, ModuleStatus, lockedWhy, moduleState, publisher, useModuleToggle, useSetupNeeded, useSetupPairing } from "./ModuleParts";
import { ConnectButton, useConnectNeeded, type Can, type Connectable } from "./Connect";
import { ChangesScope } from "./settings-ui";
import { safeHref } from "./ui";
import { SetupButton } from "./SetupButton";
import { SkeletonLines } from "./Skeleton";
import type { Advisory, MarketplaceRow, ModuleRow } from "./types";
import { EmptyState } from "./ui/EmptyState";
import { PageHeader } from "./ui/PageHeader";
import { Section } from "./ui/Section";
import { Tile, TileGrid } from "./ui/Tile";
import "./settings.css";
import "./modules.css";

export function ModulesView({ onSignIn, can }: { onSignIn: () => void; can: Can }) {
  return (
    <ChangesScope onSignIn={onSignIn}>
      {/* A page with its own main landmark (off the board, App.tsx's <main> is hidden); .mods keeps its gutters and scroll. */}
      <main className="mods page wide">
        <ModulesPanel onSignIn={onSignIn} can={can} />
      </main>
    </ChangesScope>
  );
}

/** The installed modules, or their Marketplaces: Team > Modules and Settings > Modules (inside its own changes scope) show this one panel. */
export function ModulesPanel({ onSignIn, can }: { onSignIn: () => void; can: Can }) {
  const [markets, setMarkets] = useState(false);
  return markets ? (
    <>
      <PageHeader crumb={<><a href="#/team/modules" onClick={(e) => (e.preventDefault(), setMarkets(false))}>Modules</a> / Marketplaces</>} title="Marketplaces" sub="Where modules come from, each held at a commit at least 7 days old. Updating one moves every module it holds." />
      <div className="mods-markets">
        <Marketplaces onSignIn={onSignIn} />
      </div>
    </>
  ) : (
    <ModulesList onSignIn={onSignIn} onMarkets={() => setMarkets(true)} can={can} />
  );
}

function ModulesList({ onSignIn, onMarkets, can }: { onSignIn: () => void; onMarkets: () => void; can: Can }) {
  const [mods, setMods] = useState<ModuleRow[] | null>(null);
  const [advisories, setAdvisories] = useState<Advisory[]>([]);
  const [newer, setNewer] = useState<MarketplaceRow[]>([]);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const needsSetup = useSetupNeeded();
  const needsPairing = useSetupPairing();
  const needsConnect = useConnectNeeded(can);
  useEffect(() => {
    api.modules().then(
      (r) => (setMods(r.modules), setAdvisories(r.advisories ?? [])),
      (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)),
    );
    // Newer marketplace commits: an optional extra.
    api.marketplaces().then((r) => setNewer(r.marketplaces.filter((m) => m.newer)), () => {});
  }, [onSignIn]);

  const advisoryOf = useMemo(() => new Map(advisories.map((a) => [a.module, a])), [advisories]);
  const needle = q.trim().toLowerCase();
  const match = (m: ModuleRow) => !needle || `${m.name} ${m.description} ${m.marketplace} ${m.agents.join(" ")} ${m.connections.join(" ")}`.toLowerCase().includes(needle);
  // What needs you first, then what you chose, then what they need, the core last.
  const rank = (m: ModuleRow) => (advisoryOf.has(m.name) || needsSetup.has(m.name) || needsPairing.has(m.name) || needsConnect.has(m.name) ? 0 : m.state === "on" ? 1 : m.state === "dependency" ? 2 : 3);
  const installed = (mods ?? []).filter((m) => m.state !== "off").sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const shown = installed.filter(match);

  const header = (
    <PageHeader
      title="Modules"
      sub="Each module brings agents, connections and apps. Turning one on or off is a change you approve."
      actions={
        <>
          <a className="btn" href="#/fleet/library">Browse the library</a>
          <button className="btn" onClick={onMarkets}>
            Marketplaces
          </button>
        </>
      }
    />
  );
  if (!mods)
    return (
      <>
        {header}
        {error ? (
          <EmptyState action={<button className="btn" onClick={() => location.reload()}>Try again</button>}>
            <strong>Couldn't load modules.</strong> The board couldn't read the module list: {error}
          </EmptyState>
        ) : (
          <TileGrid>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="ui-tile mods-skeleton">
                <SkeletonLines lines={3} />
              </div>
            ))}
          </TileGrid>
        )}
      </>
    );

  const grid = (list: ModuleRow[]) => (
    <TileGrid>
      {list.map((m) => (
        <ModuleTile key={m.id} m={m} setup={!m.browse && needsSetup.has(m.name)} pairing={!m.browse && needsPairing.has(m.name)} connect={m.browse ? undefined : needsConnect.get(m.name)} advisory={m.browse ? undefined : advisoryOf.get(m.name)} />
      ))}
    </TileGrid>
  );
  const nothing = shown.length === 0;
  return (
    <>
      {header}
      {advisories.map((a) => (
        <div key={a.id} className={`ui-banner ${a.severity === "high" || a.severity === "critical" ? "ui-banner-danger" : "ui-banner-warn"}`} role="alert">
          <span className="ui-banner-text">
            <strong>Security advisory for {a.module}</strong> ({a.severity}): {a.summary.replace(/^`|`$/g, "")} The fix is an ordinary update to a newer pin.
          </span>
          {a.url && (
            <a className="btn" href={safeHref(a.url)} target="_blank" rel="noreferrer noopener">
              Details
            </a>
          )}
          <a className="btn primary" href={`#/team/modules/${mods?.find((m) => m.name === a.module && !m.browse)?.id ?? a.module}`}>
            Open {a.module}
          </a>
        </div>
      ))}
      {newer.length > 0 && advisories.length === 0 && (
        <div className="ui-banner">
          <span className="ui-banner-text">A newer version of {newer.map((m) => m.name).join(", ")} is available.</span>
          <button className="btn" onClick={onMarkets}>
            Review update
          </button>
        </div>
      )}
      <div className="mods-bar">
        <input className="mods-search" type="search" placeholder="Search modules" aria-label="Search modules" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {nothing ? (
        needle ? (
          <EmptyState action={<button className="btn" onClick={() => setQ("")}>Clear search</button>}>
            <strong>Nothing matches "{q.trim()}".</strong> No installed module has that in its name, description, agents or connections.
          </EmptyState>
        ) : (
          <EmptyState action={<a className="btn primary" href="#/fleet/library">Browse the library</a>}>
            <strong>Only the core is installed.</strong> Add a module or a recipe from the library to give your agents something to do.
          </EmptyState>
        )
      ) : (
        <Section title="Installed" count={shown.length}>{grid(shown)}</Section>
      )}
    </>
  );
}

function ModuleTile({ m, setup, pairing, connect, advisory }: { m: ModuleRow; setup: boolean; pairing: boolean; connect?: { c: Connectable; word: string }; advisory?: Advisory }) {
  const t = useModuleToggle(m);
  const s = moduleState(m, { filed: t.filed, setup, pairing, connect: Boolean(connect), advisory });
  const href = `#/team/modules/${m.id}`;
  const locked = lockedWhy(m);
  const stopped = t.filed && (t.filed.stage === "failed" || t.filed.stage === "rejected");
  const action = t.busy ? null : setup ? (
    // A module switched on that only lacks its phone pairing says so here; Set up or Change setup opens the flow either way.
    <SetupButton module={m.name} primary word={s.action} />
  ) : connect ? (
    <ConnectButton c={connect.c} word={connect.word} variant="primary" />
  ) : advisory ? (
    <a className="btn primary" href={href}>Review fix</a>
  ) : (
    t.switchEl
  );
  return (
    <>
      {t.dialog}
      <Tile
        href={href}
        name={m.name}
        title={m.name}
        status={<ModuleStatus s={s} />}
        tone={s.tone === "failed" ? "failed" : s.tone === "needs" ? "needs" : undefined}
        facts={<ModuleFacts m={m} />}
        foot={
          t.busy ? (
            <a className="mods-foot-link busy" href={`#/t/${t.filed!.identifier}`}>Follow it ({t.filed!.identifier})</a>
          ) : stopped ? (
            <a className="mods-foot-link" href={`#/t/${t.filed!.identifier}`}>See why ({t.filed!.identifier})</a>
          ) : locked ? (
            <span className="mods-locked" title="Can't be turned off">
              <LockIcon />
              {locked}
            </span>
          ) : m.tier !== "official" ? (
            publisher(m)
          ) : undefined
        }
        action={action}
      >
        {m.description}
      </Tile>
    </>
  );
}
