// An add-on's page (#/agents/modules/<name>/<tab>): what it is and whether it runs, its pages, its contents (connections, routines,
// README), its settings and what changed.
import { useState, type ReactNode } from "react";
import { HttpStatusError } from "./kernel";
import { displayName } from "./connection-groups";
import { actionOf } from "./Connections";
import { ADDON_STATE, CONNECTION_STATE } from "../../sdk/src/state-names";
import { modulesApi, type ConsentShown, type ModuleContents } from "./kernel-modules";
import { cronText } from "./settings-format";
import { ModuleSettings } from "./module-settings";
import { ModuleShare } from "./ModuleShare";
import { AdvisoryBanner, ModuleStatus, moduleState, pinned, publisher, useModuleSwitch } from "./ModuleParts";
import { SavedReceipt, type useLiveSave } from "./live-save";
import { QUERIES, moduleContentsQuery, moduleRevisionsQuery, settingsQuery } from "./queries";
import { useQuery } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { Banner, Button, Dialog, Disclosure, EmptyState, Tag, Monogram, PageHeader, Section, StatusDot, Tabs, hueClass, type StatusTone } from "./ui";
import { ago, errText, isRecord } from "./util";
import "./modules.css";

type Pin = { url: string; path: string; sha: string };
/** The marketplace pin a module runs at, when it has one. */
const PinOf = (v: unknown): Pin | undefined => (isRecord(v) && typeof v.url === "string" && typeof v.path === "string" && typeof v.sha === "string" ? { url: v.url, path: v.path, sha: v.sha } : undefined);

export type ModuleTab = "overview" | "contents" | "settings" | "changes";
const TABS = [["overview", "Overview"], ["contents", "Contents"], ["settings", "Settings"], ["changes", "Changes"]] as const;

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Section title={title}>
      <div className="mod-card">{children}</div>
    </Section>
  );
}

export function ModulePage({ name, tab }: { name: string; tab: ModuleTab }) {
  const q = useQuery(QUERIES.modules);
  const pages = useQuery(QUERIES.pages).data?.pages ?? [];
  const sw = useModuleSwitch(q.reload);
  const conns = useQuery(QUERIES.connections);
  const [updating, setUpdating] = useState(false);
  const [problem, setProblem] = useState("");
  // The update (or a review of access at the running pin) the owner is reading: its pin, and what it hands out on this server.
  const [review, setReview] = useState<{ pin: Pin; got?: ConsentShown } | null>(null);
  const m = q.data?.modules.find((x) => x.name === name);
  if (!q.data)
    return (
      <main className="mods">
        {q.error ? <EmptyState action={<button className="btn" onClick={() => void q.reload()}>Try again</button>}><strong>Couldn't load this add-on.</strong> {q.error}</EmptyState> : <SkeletonLines lines={6} />}
      </main>
    );
  if (!m)
    return (
      <main className="mods">
        <EmptyState action={<a className="btn" href="#/agents/add?view=installed">Back to Installed</a>}><strong>No add-on called {name}.</strong> It may have been removed, or the link has a typo.</EmptyState>
      </main>
    );
  const s = moduleState(m);
  // The connection that still needs the owner (Set up, Connect, Reconnect) is the page's own action, next to the switch.
  const need = [...(conns.data?.tiles ?? []), ...(conns.data?.added ?? [])].find((t) => t.module === m.name && t.view.action && t.view.state !== "connected" && t.view.state !== "disabled");
  const mine = pages.filter((p) => p.module === m.name);
  const pin = pinned(m);
  const current = PinOf(m.source);
  // Opens the update's consent: the pin run as an install here and rolled back, with the lines new against the running pin.
  const read = async (pin: Pin) => {
    setReview({ pin });
    setProblem("");
    try {
      setReview({ pin, got: await modulesApi.updateConsent(m.name, pin) });
    } catch (e) {
      setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
      if (e instanceof HttpStatusError && e.code === "moved") await q.reload();
    }
  };
  // Moves the module to the pin the dialog showed, with what it showed; a listing that moved since is read again, never installed unseen.
  const update = async () => {
    if (!review?.got) return;
    setUpdating(true);
    setProblem("");
    try {
      sw.live.adopt((await modulesApi.update(m.name, review.pin, review.got.effective)).revision);
      setReview(null);
      await q.reload();
    } catch (e) {
      {
        setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
        if (e instanceof HttpStatusError && e.code === "moved") await q.reload();
      }
    } finally {
      setUpdating(false);
    }
  };
  return (
    <main className={`mods ${hueClass(m.name)}`}>
      <PageHeader
        crumb={<><a href="#/agents/add?view=installed">Installed</a> / {m.title}</>}
        face={<Monogram name={m.title} size={44} />}
        title={m.title}
        status={<><ModuleStatus s={s} /><span className="mod-meta"><span>{publisher(m)}</span></span></>}
        sub={m.description}
        actions={<>{m.on && need && actionOf(need, true)}<span className="mod-switch">{m.on ? ADDON_STATE.on : ADDON_STATE.off}{sw.switchFor(m)}</span></>}
      />
      {sw.dialog}
      {m.why && <Banner tone="danger" action={m.why.includes("access_changed") && current ? <Button size="sm" variant="primary" onClick={() => void read(current)}>Review access</Button> : undefined}>{m.why}</Banner>}
      {m.advisories.map((a) => <AdvisoryBanner key={a.id} m={m} a={a} />)}
      {m.newer && (
        <Banner action={<Button size="sm" variant="primary" onClick={() => void read(m.newer!)}>Update</Button>}>
          A newer version of {m.title} is available from its marketplace, at commit <code>{m.newer.sha.slice(0, 10)}</code>. Updating keeps it {m.on ? "on" : "off"} and you can undo it for 30 seconds.
        </Banner>
      )}
      <Dialog
        open={review !== null}
        onClose={() => setReview(null)}
        title={`Update ${m.title}`}
        actions={<><Button variant="quiet" onClick={() => setReview(null)}>Cancel</Button><Button variant="primary" disabled={updating || !review?.got} onClick={() => void update()}>{updating ? "Updating…" : "Update"}</Button></>}
      >
        <section aria-label="What it can do">
          {review?.got ? (
            <ul className="lib-plan">
              {review.got.consent.lines.map((l, i) => (
                <li key={i} className={`lib-line ${l.class}`}>
                  <span className="lib-line-text">{l.text}</span>
                  {review.got?.added.includes(l.text) && <Tag tone="needs">New</Tag>}
                </li>
              ))}
            </ul>
          ) : !problem && <p className="mod-none" role="status">Checking what it gets on this server…</p>}
          {problem && <Banner tone="danger">{problem}</Banner>}
        </section>
      </Dialog>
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
                <p className="mod-none">{m.on ? "This add-on has no page of its own." : "Its pages show in the sidebar once it is set up."}</p>
              )}
            </Section>
          </div>
          <div className="mod-side">
            <Card title="If you turn it off">
              <p>Its agents, routines and connections stop. Their tasks and the add-on's data are kept; turning it back on resumes.</p>
              {m.neededBy.length > 0 && <p><b>Stays on:</b> {m.neededBy.map((n, i) => <span key={n}>{i > 0 && ", "}<a href={`#/agents/modules/${n}`}>{n}</a></span>)}, which {m.neededBy.length > 1 ? "need" : "needs"} it and may not work without it.</p>}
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
      {tab === "contents" && <Contents name={m.name} live={sw.live} share={m.tier === "local" ? <Section title="Share"><ModuleShare m={m} /></Section> : undefined} />}
      {tab === "settings" && <ModuleSettings scope={m.name} />}
      {tab === "changes" && <ModuleChanges name={m.name} title={m.title} />}
    </main>
  );
}

const shown = (v: unknown) => (v === null || v === undefined || v === "" ? "nothing" : typeof v === "string" ? v : JSON.stringify(v));

/** The module's own revisions: its on/off and every one of its settings, newest first, with who and where it was made. */
function ModuleChanges({ name, title }: { name: string; title: string }) {
  const scopeQ = useQuery(settingsQuery(name));
  const ownQ = useQuery(moduleRevisionsQuery(name));
  const scope = scopeQ.data;
  const own = ownQ.data;
  const error = scopeQ.error || ownQ.error;
  const titles = new Map(scope?.rows.map((r) => [r.key, r.decl?.title ?? r.key]));
  const rows = scope && own ? [...new Map([...scope.revisions, ...own.revisions].map((r) => [r.id, r])).values()].sort((a, b) => b.seq - a.seq) : null;
  if (error) return <EmptyState><strong>Couldn't load the changes.</strong> {error}</EmptyState>;
  if (!rows) return <SkeletonLines lines={3} />;
  if (!rows.length) return <EmptyState><strong>No changes yet.</strong> Turning {title} on or off, or changing one of its settings, shows up here.</EmptyState>;
  return (
    <ul className="mod-changes">
      {rows.map((r) => (
        <li key={r.id}>
          <span className="mod-change-what">
            {r.changes.map((c) => (c.subject === `module:${name}` ? `${title} turned ${(isRecord(c.after) && c.after.on) ? "on" : "off"}` : `${titles.get(c.subject) ?? c.subject}: ${shown(c.before)} → ${shown(c.after)}`)).join("; ")}
            {r.undoes ? " (undone)" : ""}
          </span>
          <span className="mod-change-who">{r.by.name}, {ago(r.at)}</span>
        </li>
      ))}
    </ul>
  );
}

const CONN: Record<ModuleContents["connections"][number]["status"], [StatusTone, string]> = { connected: ["ok", CONNECTION_STATE.connected], needs_connect: ["needs", CONNECTION_STATE.notConnected], problem: ["failed", CONNECTION_STATE.needsFix], disabled: ["idle", ADDON_STATE.off] };

/** What the module brings: its connections (each opens the Connections door), its routines (Pause and Resume save at once) and its README. */
function Contents({ name, live, share }: { name: string; live: ReturnType<typeof useLiveSave>; share?: ReactNode }) {
  const q = useQuery(moduleContentsQuery(name));
  const c = q.data ?? null;
  const error = q.error;
  const load = q.reload;
  if (error) return <EmptyState><strong>Couldn't load what this add-on brings.</strong> {error}</EmptyState>;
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
                  <span className="mod-row-meta"><StatusDot tone={a.on ? "working" : "idle"}>{a.on ? "On" : "Paused or not added"}</StatusDot></span>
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
