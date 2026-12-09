// A module's page (#/agents/modules/<name>/<tab>): what it is and whether it runs, its pages, its contents (connections, routines,
// README), its settings and what changed.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { settingsApi, type RevisionRow } from "./kernel-settings";
import { displayName } from "./connection-groups";
import { actionOf } from "./Connections";
import { modulesApi, type ModuleContents } from "./kernel-modules";
import { cronText } from "./settings-format";
import { useEvents } from "./events";
import { ModuleSettings } from "./module-settings";
import { ModuleShare } from "./ModuleShare";
import { AdvisoryBanner, ModuleStatus, moduleState, pinned, publisher, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt, type useLiveSave } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { SkeletonLines } from "./Skeleton";
import { Banner, Button, Disclosure, EmptyState, Monogram, PageHeader, Section, StatusDot, Tabs, hueClass, type StatusTone } from "./ui";
import { ago } from "./util";
import "./modules.css";

export type ModuleTab = "overview" | "contents" | "settings" | "changes";
const TABS = [["overview", "Overview"], ["contents", "Contents"], ["settings", "Settings"], ["changes", "Changes"]] as const;

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Section title={title}>
      <div className="mod-card">{children}</div>
    </Section>
  );
}

export function ModulePage({ name, tab, onSignIn }: { name: string; tab: ModuleTab; go?: (hash: string) => void; onSignIn: () => void }) {
  const q = useQuery(QUERIES.modules, onSignIn);
  const pages = useQuery(QUERIES.pages, onSignIn).data?.pages ?? [];
  useEvents(["settings", "fleet"], q.reload);
  const sw = useModuleSwitch(q.reload, onSignIn);
  const conns = useQuery(QUERIES.connections, onSignIn);
  useEvents(["connections"], conns.reload);
  const [updating, setUpdating] = useState(false);
  const [problem, setProblem] = useState("");
  const m = q.data?.modules.find((x) => x.name === name);
  if (!q.data)
    return (
      <main className="mods">
        {q.error ? <EmptyState action={<button className="btn" onClick={() => void q.reload()}>Try again</button>}><strong>Couldn't load this module.</strong> {q.error}</EmptyState> : <SkeletonLines lines={6} />}
      </main>
    );
  if (!m)
    return (
      <main className="mods">
        <EmptyState action={<a className="btn" href="#/agents/modules">Back to Modules</a>}><strong>No module called {name}.</strong> It may have been removed, or the link has a typo.</EmptyState>
      </main>
    );
  const s = moduleState(m);
  // The connection that still needs the owner (Set up, Connect, Reconnect) is the page's own action, next to the switch.
  const need = [...(conns.data?.tiles ?? []), ...(conns.data?.added ?? [])].find((t) => t.module === m.name && t.view.action && t.view.state !== "connected" && t.view.state !== "disabled");
  const mine = pages.filter((p) => p.module === m.name);
  const pin = pinned(m);
  // Moves the module to the pin the banner showed; a listing that moved since is read again, never installed unseen.
  const update = async () => {
    if (!m.newer) return;
    setUpdating(true);
    setProblem("");
    try {
      sw.live.adopt((await modulesApi.update(m.name, m.newer)).revision);
      await q.reload();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else {
        setProblem(e instanceof HttpStatusError ? e.body.why : (e as Error).message);
        if (e instanceof HttpStatusError && e.code === "moved") await q.reload();
      }
    } finally {
      setUpdating(false);
    }
  };
  return (
    <main className={`mods ${hueClass(m.name)}`}>
      <PageHeader
        crumb={<><a href="#/agents/modules">Modules</a> / {m.title}</>}
        face={<Monogram name={m.title} size={44} />}
        title={m.title}
        status={<><ModuleStatus s={s} /><span className="mod-meta"><span>{publisher(m)}</span></span></>}
        sub={m.description}
        actions={<>{m.on && need && actionOf(need, true)}<span className="mod-switch">{m.on ? "On" : "Off"}{sw.switchFor(m)}</span></>}
      />
      {sw.dialog}
      {m.why && <Banner tone="danger">{m.why}</Banner>}
      {m.advisories.map((a) => <AdvisoryBanner key={a.id} m={m} a={a} />)}
      {m.newer && (
        <Banner action={<Button size="sm" variant="primary" disabled={updating} onClick={() => void update()}>{updating ? "Updating…" : "Update"}</Button>}>
          A newer version of {m.title} is available from its marketplace, at commit <code>{m.newer.sha.slice(0, 10)}</code>. Updating keeps it {m.on ? "on" : "off"} and you can undo it for 30 seconds.
          {problem && <span role="status"> {problem}</span>}
        </Banner>
      )}
      <div className="mod-saved"><SavedReceipt live={sw.live} /></div>
      <div>
        <Tabs<ModuleTab> label="Section" value={tab} tabs={TABS} href={(k) => `#/agents/modules/${m.name}${k === "overview" ? "" : `/${k}`}`} />
      </div>
      {tab === "overview" && (
        <div className="mod-body">
          <div className="mod-main">
            <Section title="Pages" count={mine.length || undefined}>
              {mine.length ? (
                <div className="mod-rows">
                  {mine.map((p) => (
                    <a key={p.id} className="mod-row" href={`#/agents/m/${p.id}`}>
                      <span className="mod-row-title">{p.title}</span>
                    </a>
                  ))}
                </div>
              ) : (
                <p className="mod-none">{m.on ? "This module has no page of its own." : "Its pages show in the sidebar once it is on."}</p>
              )}
            </Section>
          </div>
          <div className="mod-side">
            <Card title="If you turn it off">
              <p>Its agents, routines and connections stop. Their tasks and the module's data are kept; turning it back on resumes.</p>
              {m.neededBy.length > 0 && <p><b>Also stops:</b> {m.neededBy.map((n, i) => <span key={n}>{i > 0 && ", "}<a href={`#/agents/modules/${n}`}>{n}</a></span>)}, which {m.neededBy.length > 1 ? "need" : "needs"} it.</p>}
            </Card>
            {m.requires.length > 0 && (
              <Card title="Needs">
                <p>{m.requires.map((n, i) => <span key={n}>{i > 0 && ", "}<a href={`#/agents/modules/${n}`}>{n}</a></span>)}: {m.requires.length > 1 ? "they have" : "it has"} to stay on for this one to work.</p>
              </Card>
            )}
            <Card title="Details">
              <Disclosure summary="Where it comes from">
                <dl className="mod-facts">
                  <dt>Published by</dt>
                  <dd>{publisher(m)}</dd>
                  {pin && <><dt>Pinned at</dt><dd><code>{pin}</code></dd></>}
                  {m.source && "repo" in m.source && <><dt>Source</dt><dd className="mod-source">{m.source.repo}<br />{m.source.path}</dd></>}
                </dl>
              </Disclosure>
            </Card>
          </div>
        </div>
      )}
      {tab === "contents" && <Contents name={m.name} live={sw.live} onSignIn={onSignIn} share={m.tier === "local" ? <Section title="Share"><ModuleShare m={m} onSignIn={onSignIn} /></Section> : undefined} />}
      {tab === "settings" && <ModuleSettings scope={m.name} onSignIn={onSignIn} />}
      {tab === "changes" && <ModuleChanges name={m.name} title={m.title} onSignIn={onSignIn} />}
    </main>
  );
}

const shown = (v: unknown) => (v === null || v === undefined || v === "" ? "nothing" : typeof v === "string" ? v : JSON.stringify(v));

/** The module's own revisions: its on/off and every one of its settings, newest first, with who and where it was made. */
function ModuleChanges({ name, title, onSignIn }: { name: string; title: string; onSignIn: () => void }) {
  const [rows, setRows] = useState<{ revision: RevisionRow; titles: Map<string, string> }[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      const [scope, own] = await Promise.all([settingsApi.read(name), settingsApi.revisions(`module:${name}`)]);
      const titles = new Map(scope.rows.map((r) => [r.key, r.decl?.title ?? r.key]));
      const byId = new Map([...scope.revisions, ...own.revisions].map((r) => [r.id, r]));
      setRows([...byId.values()].sort((a, b) => b.seq - a.seq).map((revision) => ({ revision, titles })));
      setError("");
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError(e instanceof Error ? e.message : String(e));
    }
  }, [name, onSignIn]);
  useEffect(() => void load(), [load]);
  useEvents(["settings"], load);
  if (error) return <EmptyState><strong>Couldn't load the changes.</strong> {error}</EmptyState>;
  if (!rows) return <SkeletonLines lines={3} />;
  if (!rows.length) return <EmptyState><strong>No changes yet.</strong> Turning {title} on or off, or changing one of its settings, shows up here.</EmptyState>;
  return (
    <ul className="mod-changes">
      {rows.map(({ revision: r, titles }) => (
        <li key={r.id}>
          <span className="mod-change-what">
            {r.changes.map((c) => (c.subject === `module:${name}` ? `${title} turned ${(c.after as { on?: boolean } | null)?.on ? "on" : "off"}` : `${titles.get(c.subject) ?? c.subject}: ${shown(c.before)} → ${shown(c.after)}`)).join("; ")}
            {r.undoes ? " (undone)" : ""}
          </span>
          <span className="mod-change-who">{r.by.name}, {ago(r.at)}</span>
        </li>
      ))}
    </ul>
  );
}

const CONN: Record<ModuleContents["connections"][number]["status"], [StatusTone, string]> = { connected: ["ok", "Connected"], needs_connect: ["needs", "Needs connecting"], problem: ["failed", "Problem"], disabled: ["idle", "Off"] };

/** What the module brings: its connections (each opens the Connections door), its routines (Pause and Resume save at once) and its README. */
function Contents({ name, live, onSignIn, share }: { name: string; live: ReturnType<typeof useLiveSave>; onSignIn: () => void; share?: ReactNode }) {
  const [c, setC] = useState<ModuleContents | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => modulesApi.contents(name).then((r) => (setC(r), setError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))), [name, onSignIn]);
  useEffect(() => void load(), [load]);
  useEvents(["connections", "settings", "fleet"], load);
  if (error) return <EmptyState><strong>Couldn't load what this module brings.</strong> {error}</EmptyState>;
  if (!c) return <SkeletonLines lines={5} />;
  const pause = async (r: ModuleContents["routines"][number]) => {
    if (await live.save([{ subject: { kind: "schedule", schedule: r.id, field: "paused" }, value: !r.paused, base: r.revs.paused }])) await load();
  };
  return (
    <div className="mod-body">
      <div className="mod-main">
        <Section title="Agents" count={c.agents.length || undefined}>
          {!c.agents.length ? <p className="mod-none">No agents.</p> : (
            <div className="mod-rows">
              {c.agents.map((a) => (
                <a key={a.key} className="mod-row" href={`#/agents/all/${a.key}`}>
                  <span className="mod-row-title">{a.name}</span>
                  <span className="mod-row-meta"><StatusDot tone={a.on ? "working" : "idle"}>{a.on ? "On" : "Paused or not hired"}</StatusDot></span>
                </a>
              ))}
            </div>
          )}
        </Section>
        <Section title="Connections" count={c.connections.length || undefined}>
          {!c.connections.length ? <p className="mod-none">No connections.</p> : (
            <div className="mod-rows">
              {c.connections.map((x) => (
                <a key={x.name} className="mod-row" href="#/connections" title={x.problem ?? undefined}>
                  <span className="mod-row-title">{displayName(x.name)}</span>
                  <span className="mod-row-meta">{x.optional && x.status === "needs_connect" ? <StatusDot tone="idle">Optional</StatusDot> : <StatusDot tone={CONN[x.status][0]}>{CONN[x.status][1]}</StatusDot>}</span>
                </a>
              ))}
            </div>
          )}
        </Section>
        <Section title="Routines" count={c.routines.length || undefined}>
          {!c.routines.length ? <p className="mod-none">No routines.</p> : (
            <div className="mod-rows">
              {c.routines.map((r) => (
                <div key={r.id} className="mod-row-with-action">
                  <a className="mod-row" href={r.agent ? `#/agents/all/${r.agent.key}/settings` : "#/tasks/scheduled"} title="Change its schedule on its agent's Settings">
                    <span className="mod-row-title">{r.title}</span>
                    <span className="mod-row-meta"><StatusDot tone={r.paused ? "idle" : "working"}>{r.paused ? "Paused" : r.cron ? cronText(r.cron) : "On, when something starts it"}</StatusDot></span>
                  </a>
                  {r.waiting.length > 0 && <a className="mod-row-meta" href="#/connections">Waiting for {r.waiting.map(displayName).join(", ")}: connect</a>}
                  <Button size="sm" disabled={live.busy} onClick={() => void pause(r)}>{r.paused ? "Resume" : "Pause"}</Button>
                </div>
              ))}
            </div>
          )}
        </Section>
        {share}
        {c.readme && <Section title="README"><div className="mod-card"><pre className="mod-readme">{c.readme}</pre></div></Section>}
      </div>
    </div>
  );
}
