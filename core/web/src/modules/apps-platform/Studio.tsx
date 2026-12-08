import { useCallback, useEffect, useState, type ReactNode } from "react";
import { chatApi } from "../../kernel-chat";
import { tasksApi } from "../../kernel-tasks";
import { Composer, Conversation, type Mate } from "../../ChatPane";
import { useQuery } from "../../queries";
import { appsApi } from "./apps-api";
import { isLocalDoor, keepsSecureCookies } from "./door";
import { APP_QUERIES } from "./hooks";
import { STAGES, STAGE_WORD, appStatus, buildWords, shownStages, titleOf, type Stage } from "./apps-model";
import { BUILDER_KEYS, sharedUrl, whoOpens, type AppAccess, type AppRow, type AppsData, type BuildRow } from "./data";
import { RunControls } from "./RunControls";
import { Sharing } from "./Sharing";
import { Banner, Button, Card, EmptyState, Facts, LinkButton, Meter, Monogram, Section, StatusDot, Tag, Tags, safeHref, type StatusTone } from "../../ui";
import { agoLabel, stampOpts } from "../../util";
import "./apps.css";

// An app's Studio (#/agents/m/apps/<name>): its stages across the top (Plan, Design, Build, Live), the App builder's thread on the left
// (the build's request task, with the board's own conversation and composer), the stage's work on the right, and one primary
// action for the stage. An app with no build record (built before records) opens at Live.
// Hiring uses the same Studio (#/agents/m/apps/hire/<name>, kind "teammate"): the Agent Architect's thread and design review, and Live
// is the teammate's own page.

/** What the thread on the left needs from the board's frame. */
export type ThreadProps = { mobile: boolean; mates: Mate[]; go: (h: string) => void; toast: (t: string) => void };
type StudioKind = "app" | "teammate";

/** What differs between an app's Studio and a hire's: where it sits, who builds it, and the words for it. */
const KIND = {
  app: {
    home: "#/agents/m/apps", crumb: "Apps", what: "app", builder: "App builder", noun: "apps",
    planEmpty: "The App builder is writing the plan. It opens here when it's ready; the UI designer starts drawing at the same time.",
    designEmpty: "The UI designer is drawing it. The options show here for you to pick one.", designFrom: "from the UI designer", designing: "Being drawn",
    checks: { code: "Code written to the design", review: "Checks and review", setup: "Set up on your server", live: "Checked live, link sent to you" },
  },
  teammate: {
    home: "#/agents", crumb: "Agents", what: "teammate", builder: "Agent Architect", noun: "hires",
    planEmpty: "The Agent Architect is writing the design review. It opens here when it's ready, and the options for how it should look and feel follow.",
    designEmpty: "The Agent Architect is preparing the options. They show here for you to pick one.", designFrom: "from the Agent Architect", designing: "Being prepared",
    checks: { code: "Teammate written to the design", review: "Checks and review", setup: "Added to your team", live: "Checked live, introduced to you" },
  },
} as const;

const mb = (n: number) => `${Math.round(n / 1048576)} MB`;
const ago = (ms?: number) => (ms ? agoLabel(new Date(ms).toISOString()) : "");
const short = (sha?: string) => sha?.slice(0, 7);
const DEPLOY_TONE: Record<string, StatusTone> = { healthy: "ok", failed: "failed", starting: "idle" };
const DEPLOY_WORD: Record<string, string> = { healthy: "Healthy", failed: "Failed", starting: "Starting" };

/** The board's CSP frames its own host name on any port (`frame-src 'self' <host>:*`, the module door's): a Primer there shows here; any other opens in its own tab. */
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

export function Studio({ kind = "app", name, data, error, access, here, onSignIn, ...thread }: { kind?: StudioKind; name: string; data?: AppsData; error: string; access?: AppAccess; /** A hire: whether the teammate is on the team (its page opens); unknown while the roster loads. */ here?: boolean; onSignIn: () => void } & ThreadProps) {
  const build = data?.builds.find((b) => b.name === name);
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
  const [details, setDetails] = useState(false);

  if (!build && !app)
    return (
      <main className="studio studio-missing" aria-label={name}>
        <nav className="ui-crumb"><a href={K.home}>{K.crumb}</a> / {name}</nav>
        {error && !data && <Banner tone="danger">Couldn't load {K.noun}: {error}</Banner>}
        {data ? <EmptyState action={<LinkButton href={K.home}>{kind === "app" ? "All apps" : "Agents"}</LinkButton>}>No {K.what} named {name} is here.</EmptyState> : !error && <div className="apps-skeleton" aria-busy="true" />}
      </main>
    );

  const title = build?.title ?? titleOf(app!);
  const s = app && appStatus(app);
  const who = whoOpens(access);
  const url = app?.url ?? sharedUrl(access);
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
          {view === "design" && at === "design" && build && <UseDesign build={build} pick={chosen} sent={sent} onSent={setSent} sending={sending} setSending={setSending} toast={thread.toast} />}
          {view === "live" && kind === "teammate" && here !== false && <LinkButton variant="primary" href={`#/agents/t/${name}`}>Open {title}</LinkButton>}
          {view === "live" && app && url && (
            <>
              <Button onClick={() => copy(url, thread.toast, "App link copied")}>Share</Button>
              <OpenApp url={url} />
            </>
          )}
        </div>
      </header>
      <div className="studio-split">
        <section className="studio-thread" aria-label="Conversation">
          <Thread kind={kind} name={name} title={title} task={build?.task} onSignIn={onSignIn} {...thread} />
        </section>
        <section className="studio-pane" aria-label={STAGE_WORD[view]}>
          {view === "plan" && build && <PlanPane build={build} kind={kind} />}
          {view === "design" && build && <DesignPane kind={kind} build={build} chosen={chosen} choose={setPick} locked={!!build.picked || !!sent || sending} />}
          {view === "build" && build && <BuildPane build={build} kind={kind} />}
          {view === "live" && kind === "teammate" && <TeammateLive title={title} here={here} />}
          {view === "live" && kind === "app" && <LivePane app={app} url={url} who={who} access={access} toast={thread.toast} details={details} setDetails={setDetails} />}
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

export function PlanPane({ build, kind }: { build: BuildRow; kind: StudioKind }) {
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
function UseDesign({ build, pick, sent, onSent, sending, setSending, toast }: { build: BuildRow; pick?: string; sent?: string; onSent: (n: string) => void; sending: boolean; setSending: (on: boolean) => void; toast: (t: string) => void }) {
  if (build.picked || !build.design_task || !build.designs?.length) return null;
  const go = async () => {
    if (!pick) return;
    setSending(true);
    try {
      // The designer records its task as an identifier (T-42); the comments route takes the task's id.
      await appsApi.comment((await tasksApi.find(build.design_task!)).id, `Use this design: ${pick}`);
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
function OpenApp({ url, secureCookies = keepsSecureCookies() }: { url: string; secureCookies?: boolean }) {
  if (isLocalDoor(url) && !secureCookies) return <Button variant="primary" onClick={() => void navigator.clipboard?.writeText(url)}>Copy link</Button>;
  return <LinkButton variant="primary" href={url} external>Open app ↗</LinkButton>;
}

/** Why there is no way in yet, or that this browser can't sign in to a local door. */
function doorNote(url: string | undefined, secureCookies: boolean) {
  if (!url) return "It has no address yet. Choose where it opens under Details, Access.";
  if (isLocalDoor(url) && !secureCookies) return "Apps open in Chrome or Firefox on this Mac.";
  return null;
}

function LivePane({ app, url, who, access, toast, details, setDetails }: { app?: AppRow; url?: string; who?: string; access?: AppAccess; toast: (t: string) => void; details: boolean; setDetails: (on: boolean) => void }) {
  const s = app && appStatus(app);
  const note = app && doorNote(url, keepsSecureCookies());
  const toggle = <button type="button" className="link-btn" onClick={() => setDetails(!details)}>{details ? "Back to the app" : "Details: deploys, logs, access"}</button>;
  return (
    <>
      <PaneBar label={s && s.tone !== "ok" ? s.word : "Live"} dot={s?.tone === "ok"} link={app && toggle}>
        {[url?.replace(/^https?:\/\//, "").replace(/\/$/, ""), who].filter(Boolean).join(" · ")}
      </PaneBar>
      <div className="studio-body">
        {app?.incident && (
          <Banner tone="danger">
            <b>Not running</b> since {agoLabel(app.incident.opened_at)}: {app.incident.detail}
          </Banner>
        )}
        {note && <Banner tone="warn">{note}</Banner>}
        {details && app ? (
          <AppDetails a={app} access={access} toast={toast} />
        ) : (
          app && (
            <Card>
              <Facts
                items={[
                  !!app.does && ["What it does", app.does],
                  ["State", s && <StatusDot key="s" tone={s.tone}>{s.word}</StatusDot>],
                  !!app.sha && ["Running", <span key="v"><code>{short(app.sha)}</code>, deployed {ago(app.deployed_at)}</span>],
                  ["Who can open it", who ?? <span key="n" className="ui-none">only you, until you share it</span>],
                  !!app.owner && ["Looked after by", <a key="o" href={`#/agents/t/${app.owner}`}>{app.owner}</a>],
                ]}
              />
            </Card>
          )
        )}
      </div>
    </>
  );
}

/** A request's task id from the identifier the build record and `/api/chats` give (T-12); nothing for no request. */
function useRequestTask(ref?: string): { id?: string; error?: string } {
  const [found, setFound] = useState<{ ref: string; id?: string; error?: string } | undefined>();
  useEffect(() => {
    if (!ref) return;
    let live = true;
    tasksApi.find(ref).then((t) => live && setFound({ ref, id: t.id }), (e: Error) => live && setFound({ ref, error: e.message }));
    return () => {
      live = false;
    };
  }, [ref]);
  if (!found || found.ref !== ref) return {};
  return { ...(found.id ? { id: found.id } : {}), ...(found.error ? { error: found.error } : {}) };
}

/** The left pane: the build's request task; for an app with no build, a message to the App builder about it starts one. */
function Thread({ kind, name, title, task, onSignIn, mobile, mates, go, toast }: { kind: StudioKind; name: string; title: string; task?: string; onSignIn: () => void } & ThreadProps) {
  const { data: builders } = useQuery(APP_QUERIES.builders, onSignIn);
  // A chat about an app with no build record is kept for the app in this browser, so coming back continues it.
  const kept = `studio:chat:${name}`;
  const [started, setStarted] = useState<string | undefined>(() => localStorage.getItem(kept) ?? undefined);
  const ref = task ?? started;
  const builder = builders?.[kind];
  const request = useRequestTask(ref);
  if (ref) {
    if (request.error) return <p className="studio-thread-hint">Couldn't open the request {ref}: {request.error}</p>;
    if (!request.id) return <div className="apps-skeleton" aria-busy="true" />;
    const id = request.id;
    // The thread is the request's own task: a follow-up is a comment on it, never a message to the builder's standing chat.
    return <Conversation key={id} agent={builder ?? { key: BUILDER_KEYS[kind], name: KIND[kind].builder }} task={id} mobile={mobile} mates={mates} go={go} onSignIn={onSignIn} toast={toast} compact intercept={async (text, files) => {
      // The attachments go to the request's task first, then the words, as the conversation itself would.
      for (const f of files) await chatApi.attach(id, f);
      if (text.trim()) await tasksApi.comment(id, text);
      return true;
    }} />;
  }
  if (!builder) return <p className="studio-thread-hint">No agent builds {KIND[kind].noun} here yet: hire the {KIND[kind].builder} under Agents to change this {KIND[kind].what}.</p>;
  const send = async (text: string, files: File[]) => {
    const { identifier, task: made } = await appsApi.newChat(`About the ${KIND[kind].what} “${title}” (${name}): ${text}`, builder.key);
    for (const f of files) await chatApi.attach(made, f);
    localStorage.setItem(kept, identifier);
    setStarted(identifier);
  };
  return (
    <div className="studio-new ws-main">
      <p className="studio-thread-hint">Tell {builder.name} what to change. It plans the change with you here, then builds it.</p>
      <Composer placeholder={`Message ${builder.name}`} draftKey={`draft:${kind}:${name}`} mobile={mobile} crew={mates} onSend={send} />
    </div>
  );
}

/** Today's facts about a running app: what it can do, its deploys and logs, its health and who can open it. */
function AppDetails({ a, access, toast }: { a: AppRow; access?: AppAccess; toast: (t: string) => void }) {
  const s = appStatus(a);
  const mem = a.stats ? a.stats.mem_bytes / (a.stats.mem_limit_bytes || 1) : 0;
  const calls = Object.entries(a.calls ?? {});
  const none = <span className="ui-none">none declared</span>;
  const [deploys, setDeploys] = useState<AppRow["deploys"]>(a.deploys);
  const [deployError, setDeployError] = useState("");
  const load = useCallback(() => appsApi.status(a.name).then((d) => (setDeploys(d), setDeployError("")), (e: Error) => setDeployError(e.message)), [a.name]);
  useEffect(() => void load(), [load]);
  return (
    <div className="ui-split studio-details">
      <div>
        <Section title="What it can do" hint="Read from its module: what the app is allowed to read, call and ask for.">
          <Card>
            <Facts
              items={[
                ["Looked after by", a.owner ? <a key="o" href={`#/agents/t/${a.owner}`}>{a.owner}</a> : <span className="ui-none">no agent</span>],
                ["Reads", a.sources?.length ? <Tags key="s">{a.sources.map((x) => <Tag key={x}>{x}</Tag>)}</Tags> : none],
                ["Calls", calls.length ? <Tags key="c">{calls.flatMap(([c, tools]) => tools.map((t) => <Tag key={`${c}.${t}`}>{`${c}: ${t}`}</Tag>))}</Tags> : none],
                ["Actions", a.actions?.length ? <ul key="x" className="apps-actions">{a.actions.map((x) => <li key={x.name}><b>{x.name}</b>: {x.does}</li>)}</ul> : none],
              ]}
            />
          </Card>
        </Section>
        <Section title="Deploys" count={deploys?.length ?? 0} hint="Newest first: which commit, what kind of start, and how it ended.">
          {deployError && <Banner tone="warn">Couldn't read the deploys: {deployError}</Banner>}
          {deploys?.length ? (
            <div className="ui-rows">
              {deploys.map((d, i) => (
                <div key={`${d.sha}-${i}`} className="apps-deploy">
                  <StatusDot tone={DEPLOY_TONE[d.status] ?? "idle"}>{DEPLOY_WORD[d.status] ?? d.status}</StatusDot>
                  <code>{short(d.sha)}</code>
                  <span className="apps-deploy-by">{d.by}</span>
                  <time dateTime={new Date(d.at).toISOString()} title={new Date(d.at).toLocaleString(undefined, stampOpts())}>{ago(d.at)}</time>
                </div>
              ))}
            </div>
          ) : (
            !deployError && <EmptyState>Not deployed yet. The App builder deploys it once its first change is merged.</EmptyState>
          )}
          <RunControls name={a.name} toast={toast} onDone={load} />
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
        <Section title="Access" hint="Who may open the app beyond you. You always can.">
          <Sharing app={a.name} access={access} toast={toast} />
        </Section>
        <Section title="About">
          <Card>
            <Facts
              items={[
                !!a.repo && ["Source", <code key="r">{a.repo}</code>],
                !!a.sha && ["Running", <span key="v"><code>{short(a.sha)}</code>, deployed {ago(a.deployed_at)}</span>],
              ]}
            />
          </Card>
        </Section>
      </div>
    </div>
  );
}

/** The app's newest container lines (the platform's app_logs), read once when Details opens. App-authored text, shown as text. */
function RecentLogs({ name }: { name: string }) {
  const [logs, setLogs] = useState<string | undefined>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    appsApi.logs(name).then((r) => live && setLogs(r), (e: Error) => live && setError(e.message));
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
