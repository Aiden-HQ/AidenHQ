import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type AppAdmins } from "./api";
import { Composer, Conversation } from "./ChatPane";
import { QUERIES, useQuery } from "./queries";
import { STAGES, STAGE_WORD, appStatus, buildWords, shownStages, titleOf, whoOpens, type Stage } from "./apps-model";
import type { AppRow, Assignee, BuildRow } from "./types";
import { Banner, Button, Card, EmptyState, Facts, LinkButton, Meter, Monogram, Section, StatusDot, Tag, Tags, safeHref, type StatusTone } from "./ui";
import { agoLabel, isLocalDoor, keepsSecureCookies, stampOpts } from "./util";
import "./apps.css";

// An app's Studio (#/apps/<name>): its stages across the top (Plan, Design, Build, Live), the App builder's thread on the left
// (the build's request task, with the board's own conversation and composer), the stage's work on the right, and one primary
// action for the stage. An app with no build record (built before records) opens at Live.
// Hiring uses the same Studio (#/team/hire/<name>, kind "teammate"): the Agent Architect's thread and design review, and Live
// is the teammate's own page.

/** What the thread on the left needs from the board's frame. */
export type ThreadProps = { mobile: boolean; crew: Assignee[]; faces: Assignee[]; prefix: string; go: (h: string) => void; toast: (t: string) => void };
type AppsData = { apps: AppRow[]; builds?: BuildRow[]; error?: string };
export type StudioKind = "app" | "teammate";

/** What differs between an app's Studio and a hire's: where it sits, who builds it, and the words for it. */
const KIND = {
  app: {
    home: "#/apps", crumb: "Apps", what: "app", builder: "App builder", noun: "apps",
    planEmpty: "The App builder is writing the plan. It opens here when it's ready; the UI designer starts drawing at the same time.",
    designEmpty: "The UI designer is drawing it. The options show here for you to pick one.", designFrom: "from the UI designer", designing: "Being drawn",
    checks: { code: "Code written to the design", review: "Checks and review", setup: "Set up on your server", live: "Checked live, link sent to you" },
  },
  teammate: {
    home: "#/team", crumb: "Team", what: "teammate", builder: "Agent Architect", noun: "hires",
    planEmpty: "The Agent Architect is writing the design review. It opens here when it's ready, and the options for how it should look and feel follow.",
    designEmpty: "The Agent Architect is preparing the options. They show here for you to pick one.", designFrom: "from the Agent Architect", designing: "Being prepared",
    checks: { code: "Teammate written to the design", review: "Checks and review", setup: "Added to your team", live: "Checked live, introduced to you" },
  },
} as const;

const mb = (n: number) => `${Math.round(n / 1048576)} MB`;
const ago = (ms?: number) => (ms ? agoLabel(new Date(ms).toISOString()) : "");
const short = (sha?: string) => sha?.slice(0, 7);
const DEPLOY_TONE: Record<string, StatusTone> = { healthy: "ok", failed: "failed", build_failed: "failed", rolled_back: "idle" };
const DEPLOY_WORD: Record<string, string> = { healthy: "Healthy", failed: "Failed", build_failed: "Build failed", rolled_back: "Rolled back" };

/** The self-hosted Primer door is at the board's own host name (on its own port), and lets the board frame it; any other Primer opens in its own tab. */
const framable = (url: string) => {
  try {
    return new URL(url).hostname === location.hostname && signsIn(url);
  } catch {
    return false;
  }
};
/** A door on plain http signs in with a Secure cookie, which some browsers (Safari) drop there. */
const signsIn = (url: string) => !url.startsWith("http:") || keepsSecureCookies();

const copy = (text: string, toast: (t: string) => void, said: string) =>
  void navigator.clipboard?.writeText(text).then(() => toast(said), () => toast("Couldn't copy: your browser blocked it"));

export function Studio({ kind = "app", name, data, error, admins, here, onSignIn, reload, ...thread }: { kind?: StudioKind; name: string; data?: AppsData; error: string; admins?: AppAdmins; /** A hire: whether the teammate is on the team (its page opens); unknown while the roster loads. */ here?: boolean; onSignIn: () => void; reload: () => Promise<unknown> } & ThreadProps) {
  const build = data?.builds?.find((b) => b.name === name);
  const app = data?.apps.find((a) => a.name === name);
  const K = KIND[kind];
  const at: Stage = build?.stage ?? "live";
  const [view, setView] = useState<Stage>(at);
  // The stage moving on (a poll) shows the new stage.
  useEffect(() => setView(at), [at]);
  const [pick, setPick] = useState<string | undefined>();
  // The pick being sent or sent and not yet recorded (kept here, so switching stages never forgets it): the cards hold it until the designer records it.
  const [sent, setSent] = useState<string | undefined>();
  const [sending, setSending] = useState(false);
  const sendIds = useRef<Record<string, string>>({});
  const [details, setDetails] = useState(false);

  if (!build && !app)
    return (
      <main className="studio studio-missing" aria-label={name}>
        <nav className="ui-crumb"><a href={K.home}>{K.crumb}</a> / {name}</nav>
        {error && !data && <Banner tone="danger">Couldn't load {K.noun}: {error}</Banner>}
        {data?.error && <Banner tone="warn">The apps platform didn't answer: {data.error}</Banner>}
        {data ? !data.error && <EmptyState action={<LinkButton href={K.home}>{kind === "app" ? "All apps" : "Team"}</LinkButton>}>No {K.what} named {name} is here.</EmptyState> : !error && <div className="apps-skeleton" aria-busy="true" />}
      </main>
    );

  const title = build?.title ?? titleOf(app!);
  const s = app && appStatus(app);
  const who = whoOpens(admins);
  const sub = at === "live" ? (kind === "teammate" ? (here === false ? "Not on your team now" : "On your team") : s ? (s.tone === "ok" && who ? `Live · ${who}` : s.word) : "Going live") : buildWords(build!);
  const chosen = build?.picked ?? sent ?? pick ?? build?.designs?.[0]?.name;
  return (
    <main className="studio" aria-label={title}>
      <header className="studio-head">
        <a className="studio-crumb" href={K.home}>{K.crumb} /</a>
        <Monogram name={name} size={32} />
        <div className="studio-name">
          <h1>{title}</h1>
          <p>{sub}</p>
        </div>
        <Stages shown={shownStages(kind, build)} at={STAGES.indexOf(at)} view={STAGES.indexOf(view)} live={kind === "app" && !!app} onView={(i) => (setView(STAGES[i]!), setDetails(false))} />
        <div className="studio-actions">
          {view === "plan" && build?.plan_url && <Button onClick={() => copy(build.plan_url!, thread.toast, "Plan link copied: whoever you share it with can comment in Primer")}>Share for comments</Button>}
          {view === "design" && at === "design" && build && <UseDesign build={build} pick={chosen} sent={sent} onSent={setSent} sending={sending} setSending={setSending} sendIds={sendIds.current} toast={thread.toast} />}
          {view === "live" && kind === "teammate" && here !== false && <LinkButton variant="primary" href={`#/team/${name}`}>Open {title}</LinkButton>}
          {view === "live" && app?.url && (
            <>
              <Button onClick={() => copy(app.url!, thread.toast, "App link copied")}>Share</Button>
              <OpenApp a={app} />
            </>
          )}
        </div>
      </header>
      <div className="studio-split">
        <section className="studio-thread" aria-label="Conversation">
          <Thread kind={kind} name={name} title={title} task={build?.task} onSignIn={onSignIn} reload={reload} {...thread} />
        </section>
        <section className="studio-pane" aria-label={STAGE_WORD[view]}>
          {view === "plan" && build && <PlanPane build={build} kind={kind} />}
          {view === "design" && build && <DesignPane kind={kind} build={build} chosen={chosen} choose={setPick} locked={!!build.picked || !!sent || sending} />}
          {view === "build" && build && <BuildPane build={build} kind={kind} />}
          {view === "live" && kind === "teammate" && <TeammateLive title={title} here={here} />}
          {view === "live" && kind === "app" && <LivePane name={name} app={app} who={who} admins={admins} details={details} setDetails={setDetails} />}
        </section>
      </div>
    </main>
  );
}

/** Plan, Design, Build, Live: the ones reached open their pane (Live too while a running app changes); the current one is ringed. */
function Stages({ shown, at, view, live, onView }: { shown: readonly Stage[]; at: number; view: number; live: boolean; onView: (i: number) => void }) {
  return (
    <ol className="studio-stages" aria-label="Stages">
      {STAGES.map((st, i) => shown.includes(st) && (
        <li key={st} className={i < at ? "done" : i === at ? "now" : "next"}>
          {i > 0 && st !== shown[0] && <span className="studio-link" aria-hidden />}
          <button type="button" disabled={i > at && !(st === "live" && live)} aria-current={i === view ? "step" : undefined} onClick={() => onView(i)}>
            <span className="studio-dot" aria-hidden>
              {i < at && (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2">
                  <path d="M5 12l5 5L20 7" />
                </svg>
              )}
            </span>
            {STAGE_WORD[st]}
          </button>
        </li>
      ))}
    </ol>
  );
}

/** The bar over a stage's pane: its name, a line about it, and a link on the right. */
function PaneBar({ label, children, link, dot }: { label: string; children?: ReactNode; link?: ReactNode; dot?: boolean }) {
  return (
    <div className="studio-bar">
      {dot && <i className="studio-live-dot" aria-hidden />}
      <b>{label}</b>
      {children && <span className="studio-bar-text">{children}</span>}
      <span className="studio-bar-end">{link}</span>
    </div>
  );
}

function PlanPane({ build, kind }: { build: BuildRow; kind: StudioKind }) {
  const url = build.plan_url;
  const open = url && <a href={safeHref(url)} target="_blank" rel="noreferrer noopener">Open in Primer ↗</a>;
  return (
    <>
      <PaneBar label="Plan" link={open}>{url ? "In Primer · comment on any line" : "Being written"}</PaneBar>
      {url && framable(url) ? (
        <iframe className="studio-frame" src={url} title={`The plan for ${build.title}, in Primer`} />
      ) : (
        <div className="studio-body">
          {url ? (
            <div className="studio-card">
              <h2>{build.title}: the plan</h2>
              {signsIn(url) ? (
                <>
                  <p>Your Primer opens in its own tab. Comment on any line there; the {KIND[kind].builder} reads every comment.</p>
                  <LinkButton variant="primary" href={url} external>Open in Primer</LinkButton>
                </>
              ) : (
                <>
                  <p>This browser can't sign in to this server's Primer on plain http. Open the link in Chrome or Firefox on this Mac.</p>
                  <Button variant="primary" onClick={() => void navigator.clipboard?.writeText(url)}>Copy link</Button>
                </>
              )}
            </div>
          ) : (
            <EmptyState>{KIND[kind].planEmpty}</EmptyState>
          )}
        </div>
      )}
    </>
  );
}

/** A design option's image: an address the board serves (a task's file), never another site. */
const imageSrc = (src: string) => {
  try {
    const u = new URL(src, location.href);
    return u.origin === location.origin ? u.pathname + u.search : undefined;
  } catch {
    return undefined;
  }
};

function DesignPane({ kind, build, chosen, choose, locked }: { kind: StudioKind; build: BuildRow; chosen?: string; choose: (n: string) => void; locked: boolean }) {
  const designs = build.designs ?? [];
  const n = designs.length;
  return (
    <>
      <PaneBar label="Design">{n ? `${n === 1 ? "One direction" : `${n} directions`} ${KIND[kind].designFrom}` : KIND[kind].designing}</PaneBar>
      <div className="studio-body">
        {n ? (
          <div className="studio-designs" role="radiogroup" aria-label="Designs">
            {designs.map((d) => {
              const on = d.name === chosen;
              return (
                <button key={d.name} type="button" role="radio" aria-checked={on} className={`studio-design${on ? " on" : ""}`} onClick={() => choose(d.name)} disabled={locked}>
                  <span className="studio-shot">{imageSrc(d.image) ? <img src={imageSrc(d.image)} alt="" /> : null}</span>
                  <span className="studio-design-name">
                    <b>{d.name}</b>
                    {on && <span className="studio-pill">{locked ? "Picked" : "Selected"}</span>}
                  </span>
                  <span className="studio-design-does">{d.does}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <EmptyState>{KIND[kind].designEmpty}</EmptyState>
        )}
      </div>
    </>
  );
}

/** Use this design: the owner's pick, posted on the UI designer's task as the owner's own words (the answer it waits for). */
function UseDesign({ build, pick, sent, onSent, sending, setSending, sendIds, toast }: { build: BuildRow; pick?: string; sent?: string; onSent: (n: string) => void; sending: boolean; setSending: (on: boolean) => void; /** One id per pick, so a retry of a send that was stored never posts it twice. */ sendIds: Record<string, string>; toast: (t: string) => void }) {
  if (build.picked || !build.design_task || !build.designs?.length) return null;
  const go = async () => {
    if (!pick) return;
    setSending(true);
    try {
      await api.comment(build.design_task!, `Use this design: ${pick}`, false, true, (sendIds[pick] ??= `pick-${Date.now()}`));
      onSent(pick);
      toast(`Sent: the UI designer hands “${pick}” to the engineer`);
    } catch (e) {
      toast(`Couldn't send your pick: ${(e as Error).message}`);
    } finally {
      setSending(false);
    }
  };
  return (
    <Button variant="primary" disabled={!pick || sending || !!sent} onClick={() => void go()}>
      {sent ? "Sent" : "Use this design"}
    </Button>
  );
}

const CHECK_KEYS = ["code", "review", "setup", "live"] as const;

function BuildPane({ build, kind }: { build: BuildRow; kind: StudioKind }) {
  const CHECKS = CHECK_KEYS.map((k) => [k, KIND[kind].checks[k]] as const);
  const image = build.designs?.find((d) => d.name === build.picked)?.image;
  const next = CHECKS.findIndex(([k]) => !build.checks?.[k]);
  const claude = build.builder === "claude";
  return (
    <>
      <PaneBar label="Build" link={build.pr && <a href={safeHref(build.pr)} target="_blank" rel="noreferrer noopener">See the code ↗</a>}>
        {build.picked ? `Building to “${build.picked}”` : "Being built"}
        {claude ? " in Claude Code" : ""}
      </PaneBar>
      <div className="studio-body studio-build">
        {image && imageSrc(image) && <span className="studio-shot studio-build-shot"><img src={imageSrc(image)} alt={`The picked design, ${build.picked}`} /></span>}
        <div className="studio-checks">
          <ul>
            {CHECKS.map(([k, words], i) => (
              <li key={k} className={build.checks?.[k] ? "done" : i === next ? "now" : "next"} aria-label={`${words}${build.checks?.[k] ? ": done" : i === next ? ": under way" : ""}`}>
                <span className="studio-check" aria-hidden>
                  {build.checks?.[k] && (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                      <path d="M5 12l5 5L20 7" />
                    </svg>
                  )}
                </span>
                {words}
              </li>
            ))}
          </ul>
          <p>{claude ? "Claude Code reports each step here as it goes." : "Nothing needed from you. You'll get a message with the link when it's live."}</p>
        </div>
      </div>
    </>
  );
}

/** A hire that is live is on the team: its page is the Live stage (no screenshot). */
function TeammateLive({ title, here }: { title: string; here?: boolean }) {
  return (
    <>
      <PaneBar label="Live" dot={here !== false}>{here === false ? "Not on your team now" : "On your team"}</PaneBar>
      <div className="studio-body">
        <div className="studio-card">
          <h2>{here === false ? `${title} isn't on your team now` : `${title} is on your team`}</h2>
          <p>{here === false ? "It was added, and has since been removed." : `Talk to it, see what it is working on and change how it works on its own page: Open ${title}, above.`}</p>
        </div>
      </div>
    </>
  );
}

/**
 * The way into an app: Open app where this browser can sign in; a local door doesn't open in Safari (it keeps no Secure cookie
 * on plain http), so there a Copy link.
 */
function OpenApp({ a, secureCookies = keepsSecureCookies() }: { a: AppRow; secureCookies?: boolean }) {
  if (isLocalDoor(a.url) && !secureCookies) return <Button variant="primary" onClick={() => void navigator.clipboard?.writeText(a.url!)}>Copy link</Button>;
  return <LinkButton variant="primary" href={a.url!} external>Open app ↗</LinkButton>;
}

/** Why it can't be opened, in apps-mcp's words; or that this browser can't sign in to a local door. */
function doorNote(a: AppRow, secureCookies: boolean) {
  if (!a.url && a.unpublished) return typeof a.unpublished === "string" ? a.unpublished : "Opens in a browser through Tailscale's apps node or a shared host.";
  if (isLocalDoor(a.url) && !secureCookies) return "Apps open in Chrome or Firefox on this Mac.";
  return null;
}

function LivePane({ name, app, who, admins, details, setDetails }: { name: string; app?: AppRow; who?: string; admins?: AppAdmins; details: boolean; setDetails: (on: boolean) => void }) {
  // The address that failed (no screenshot yet): a newer screenshot has a new address, which loads again.
  const shot = `/api/apps/${name}/shot${app?.shot_at ? `?at=${app.shot_at}` : ""}`;
  const [failed, setFailed] = useState("");
  const s = app && appStatus(app);
  const note = app && doorNote(app, keepsSecureCookies());
  const toggle = <button type="button" className="link-btn" onClick={() => setDetails(!details)}>{details ? "Back to the app" : "Details: deploys, logs, access"}</button>;
  return (
    <>
      <PaneBar label={s && s.tone !== "ok" ? s.word : "Live"} dot={s?.tone === "ok"} link={app && toggle}>
        {[app?.url?.replace(/^https?:\/\//, "").replace(/\/$/, ""), who].filter(Boolean).join(" · ")}
      </PaneBar>
      <div className="studio-body">
        {app?.incident && (
          <Banner tone="danger">
            <b>Not running</b> since {agoLabel(app.incident.opened_at)}: {app.incident.detail}
          </Banner>
        )}
        {note && <Banner tone="warn">{note}</Banner>}
        {details && app ? (
          <AppDetails a={app} admins={admins} />
        ) : failed === shot ? (
          <EmptyState>No screenshot yet. It shows here after the App builder checks the app live.</EmptyState>
        ) : (
          <img className="studio-live-shot" src={shot} alt={`${titleOf(app ?? { name })}, as it looked when last checked`} onError={() => setFailed(shot)} />
        )}
      </div>
    </>
  );
}

/** The left pane: the build's request task; for an app with no build, a message to the App builder about it starts one. */
function Thread({ kind, name, title, task, onSignIn, reload, mobile, crew, faces, prefix, go, toast }: { kind: StudioKind; name: string; title: string; task?: string; onSignIn: () => void; reload: () => Promise<unknown> } & ThreadProps) {
  const { data: builders } = useQuery(QUERIES.builders, onSignIn);
  // A chat about an app with no build record is kept for the app in this browser, so coming back continues it.
  const kept = `studio:chat:${name}`;
  const [started, setStarted] = useState<string | undefined>(() => localStorage.getItem(kept) ?? undefined);
  const ref = task ?? started;
  if (ref) return <Conversation key={ref} refId={ref} mobile={mobile} crew={crew} faces={faces} prefix={prefix} go={go} onSignIn={onSignIn} toast={toast} reloadList={reload} bare />;
  const builder = builders?.[kind];
  if (!builder) return <p className="studio-thread-hint">No agent builds {KIND[kind].noun} here yet: add the {KIND[kind].builder} on Team to change this {KIND[kind].what}.</p>;
  const send = async (text: string) => {
    const { identifier } = await api.newChat(`About the ${KIND[kind].what} “${title}” (${name}): ${text}`, builder.key);
    localStorage.setItem(kept, identifier);
    setStarted(identifier);
  };
  return (
    <div className="studio-new ws-main">
      <p className="studio-thread-hint">Tell {builder.name} what to change. It plans the change with you here, then builds it.</p>
      <Composer placeholder={`Message ${builder.name}`} draftKey={`draft:${kind}:${name}`} mobile={mobile} crew={crew} onSend={send} noFiles />
    </div>
  );
}

/** Today's facts about a running app: what it can do, its deploys and logs, its health and who can open it. */
function AppDetails({ a, admins }: { a: AppRow; admins?: AppAdmins }) {
  const s = appStatus(a);
  const mem = a.stats ? a.stats.mem_bytes / (a.stats.mem_limit_bytes || 1) : 0;
  const calls = Object.entries(a.calls ?? {});
  const none = <span className="ui-none">none declared</span>;
  return (
    <div className="ui-split studio-details">
      <div>
        <Section title="What it can do" hint="Read from its module: what the app is allowed to read, call and ask for.">
          <Card>
            <Facts
              items={[
                ["Looked after by", a.owner ? <a key="o" href={`#/team/${a.owner}`}>{a.owner}</a> : <span className="ui-none">no agent</span>],
                ["Reads", a.sources?.length ? <Tags key="s">{a.sources.map((x) => <Tag key={x}>{x}</Tag>)}</Tags> : none],
                ["Calls", calls.length ? <Tags key="c">{calls.flatMap(([c, tools]) => tools.map((t) => <Tag key={`${c}.${t}`}>{`${c}: ${t}`}</Tag>))}</Tags> : none],
                ["Actions", a.actions?.length ? <ul key="x" className="apps-actions">{a.actions.map((x) => <li key={x.name}><b>{x.name}</b>: {x.does}</li>)}</ul> : none],
              ]}
            />
          </Card>
        </Section>
        <Section title="Deploys" count={a.deploys?.length ?? 0} hint="Newest first: which commit, by whom, and how it ended.">
          {a.deploys?.length ? (
            <div className="ui-rows">
              {a.deploys.map((d, i) => (
                <div key={`${d.sha}-${i}`} className="apps-deploy">
                  <StatusDot tone={DEPLOY_TONE[d.status] ?? "idle"}>{DEPLOY_WORD[d.status] ?? d.status}</StatusDot>
                  <code>{short(d.sha)}</code>
                  <span className="apps-deploy-by">{d.by}</span>
                  <time dateTime={new Date(d.at).toISOString()} title={new Date(d.at).toLocaleString(undefined, stampOpts())}>{ago(d.at)}</time>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState>Not deployed yet. The DevOps Engineer deploys it once its first change is merged.</EmptyState>
          )}
        </Section>
        <RecentLogs name={a.name} />
      </div>
      <div>
        <Section title="Health">
          <Card>
            <Facts
              items={[
                ["State", <StatusDot key="s" tone={s.tone}>{s.word}</StatusDot>],
                a.stats && ["CPU", `${a.stats.cpu_pct.toFixed(0)}%`],
                a.stats && ["Memory", <div key="m" className="apps-mem"><span>{mb(a.stats.mem_bytes)} of {mb(a.stats.mem_limit_bytes)}</span><Meter value={mem} tone={mem > 0.85 ? "needs" : undefined} label="Memory" /></div>],
              ]}
            />
          </Card>
        </Section>
        <Section title="Access">
          <Card>
            <Facts
              items={[
                ["Who can open it", admins ? (admins.default === "blocked" ? "People its admins add" : `Everyone signed in, as ${admins.default}`) : <span className="ui-none">AidenHQ's admins (not shared through a sign-in)</span>],
                admins && ["Its admins", admins.admins.length ? <Tags key="a">{admins.admins.map((e) => <Tag key={e}>{e}</Tag>)}</Tags> : <span className="ui-none">none yet</span>],
              ]}
            />
            {admins && <p><a href={`https://${admins.host}/.aidenhq/access`} target="_blank" rel="noreferrer noopener">Manage who can open it</a> on its access page.</p>}
          </Card>
        </Section>
        <Section title="About">
          <Card>
            <Facts
              items={[
                ["Deploys", a.auto_deploy === false ? "When an agent asks" : "Each merged change"],
                !!a.repo && ["Source", <code key="r">{a.repo}</code>],
                !!a.panel && ["In the nav", a.panel],
                !!a.sha && ["Running", <span key="v"><code>{short(a.sha)}</code>, deployed {ago(a.deployed_at)}{a.deployed_by ? ` by ${a.deployed_by}` : ""}</span>],
              ]}
            />
          </Card>
        </Section>
      </div>
    </div>
  );
}

/** The app's newest container logs (apps-mcp's app_logs), read once when Details opens. App-authored text, shown as text. */
function RecentLogs({ name }: { name: string }) {
  const [logs, setLogs] = useState<string | undefined>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.appLogs(name).then((r) => live && setLogs(r.logs), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [name]);
  return (
    <Section title="Recent logs" hint="The newest lines its containers printed.">
      {error ? <Banner tone="warn">Couldn't read the logs: {error}</Banner> : logs === undefined ? <div className="apps-skeleton" aria-busy="true" /> : logs.trim() ? <pre className="apps-logs" tabIndex={0}>{logs.trim().split("\n").slice(-60).join("\n")}</pre> : <EmptyState>Nothing logged yet.</EmptyState>}
    </Section>
  );
}
