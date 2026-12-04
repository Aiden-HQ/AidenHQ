import { useRef, useState } from "react";
import { usePoll } from "./settings-ui";
import { useBuildInClaude } from "./build-in-claude";
import { api, type AppAdmins } from "./api";
import { QUERIES, useQuery } from "./queries";
import { LaunchBar, type LaunchSection } from "./LaunchBar";
import { STAGES, STAGE_WORD, appStatus, buildWords, lately, matching, needsYou, openBuilds, titleOf, whoOpens } from "./apps-model";
import { Studio, type ThreadProps } from "./Studio";
import type { AppRow, BuildRow } from "./types";
import { Banner, EmptyState, Monogram, Page, Tile } from "./ui";
import { agoLabel } from "./util";
import "./apps.css";

// Apps (#/apps): a launcher. One bar opens an app or describes a new one; cards for the builds under way and the apps that
// run; what changed lately; ideas to start from. Each app opens into its Studio (#/apps/<name>, Studio.tsx).

const IDEAS: [string, number][] = [["Team velocity from GitHub", 0], ["Customer asks from Slack", 3], ["Hiring pipeline from email", 1], ["On-call load from incidents", 5]];

export function AppsView({ app, onSignIn, ...thread }: { app?: string; onSignIn: () => void } & ThreadProps) {
  const { data, error, reload } = useQuery(QUERIES.apps, onSignIn);
  const { data: acc } = useQuery(QUERIES.appAccess, onSignIn);
  usePoll(reload, 10_000);
  const admins = (name: string) => acc?.apps.find((x) => x.app === name);
  if (app) return <Studio name={app} data={data} error={error} admins={admins(app)} onSignIn={onSignIn} reload={reload} {...thread} />;
  return <Launcher data={data} error={error} admins={admins} reload={reload} onSignIn={onSignIn} go={thread.go} />;
}

function Launcher({ data, error, admins, reload, onSignIn, go }: { data?: { apps: AppRow[]; builds?: BuildRow[]; error?: string; node?: { up: boolean; login_url?: string } }; error: string; admins: (name: string) => AppAdmins | undefined; reload: () => Promise<unknown>; onSignIn: () => void; go: (h: string) => void }) {
  const { data: builders } = useQuery(QUERIES.builders, onSignIn);
  const claude = useBuildInClaude("app");
  const [q, setQ] = useState("");
  const [filing, setFiling] = useState<"" | "busy" | string>("");
  const input = useRef<HTMLInputElement>(null);
  const apps = data?.apps ?? [];
  const builds = openBuilds(apps, data?.builds ?? []);
  const builder = builders?.app;

  // Broken apps first, then by title; a build whose app is listed takes that app's place.
  const rank = (a: AppRow) => ["failed", "idle", "ok"].indexOf(appStatus(a).tone);
  const shownApps = apps.filter((a) => !builds.some((b) => b.name === a.name)).sort((x, y) => rank(x) - rank(y) || titleOf(x).localeCompare(titleOf(y)));
  const shownBuilds = [...builds].sort((x, y) => Number(!!needsYou(y)) - Number(!!needsYou(x)) || y.updated_at - x.updated_at);
  const hits = new Set(matching(q, apps, builds).map((m) => m.name));
  // The cards narrow to what the text names; text that names nothing (a new app being described) leaves them all.
  const filtered = hits.size ? { builds: shownBuilds.filter((b) => hits.has(b.name)), apps: shownApps.filter((a) => hits.has(a.name)) } : { builds: shownBuilds, apps: shownApps };

  async function file(text: string) {
    if (!builder || filing === "busy") return;
    setFiling("busy");
    let identifier: string;
    try {
      ({ identifier } = await api.newChat(`New app: ${text}`, builder.key));
    } catch (e) {
      return setFiling(`Couldn't ask the App builder: ${(e as Error).message}`);
    }
    // Filed: whatever the lookup says, the request is open, so the owner lands on it (its Studio once the record exists).
    const fresh = await api.apps().then((r) => r.builds?.find((b) => b.task === identifier), () => undefined);
    void reload();
    setFiling("");
    go(fresh ? `#/apps/${fresh.name}` : `#/t/${identifier}`);
  }

  const text = q.trim();
  const found = matching(q, apps, builds).slice(0, 5);
  const open: LaunchSection = { label: "Open", rows: found.map((m) => ({ key: `open-${m.name}`, icon: <Monogram name={m.name} size={32} />, title: m.title, run: () => go(`#/apps/${m.name}`) })), empty: <>No app matches “{text}”.</> };
  const busy = filing === "busy";
  const fresh: LaunchSection = {
    label: "New app",
    rows: [
      ...(builder ? [{ key: "build", icon: <span className="lb-plus" aria-hidden>+</span>, title: <>Build “{text}”</>, sub: "The App builder writes a plan you can comment on, then builds it", run: () => void file(text), disabled: busy }] : []),
      { key: "claude", icon: <span className="lb-code" aria-hidden>‹›</span>, title: "Build it in Claude Code instead", sub: "Copies a prompt for your own session; it lands here when done", run: () => void claude.start(text), disabled: busy },
    ],
  };
  // Text that names an app opens it (Enter never files a build then); otherwise the new-app rows lead.
  const sections = !data ? [] : found.length ? [open, fresh] : [fresh, open];

  const recent = lately(apps, builds);
  const empty = data && !data.error && !apps.length && !builds.length;
  return (
    <Page className="apps-page" label="Apps">
      <div className="apps-top">
        <h1>Apps</h1>
        <div className="apps-ask">
          <LaunchBar label="Open or build an app" placeholder="Open an app, or describe a new one…" value={q} onChange={(v) => (setQ(v), filing && !busy && setFiling(""))} sections={sections} inputRef={input} />
          {busy ? <p className="apps-note" role="status">Asking the App builder…</p> : filing && <p className="apps-note apps-error" role="alert">{filing}</p>}
          {claude.panel}
        </div>
      </div>
      {error && <Banner tone="danger">Couldn't load apps: {error}</Banner>}
      {data?.error && <Banner tone="warn">The apps platform didn't answer: {data.error}</Banner>}
      {data?.node?.login_url && (
        <Banner tone="warn">
          Agent-built apps need one Tailscale sign-in. <a href={data.node.login_url} target="_blank" rel="noreferrer">Approve the apps node</a> as yourself; apps then open on your tailnet.
        </Banner>
      )}
      <div className="apps-cols">
        <div className="apps-main">
          {!data ? (
            !error && <div className="apps-cards">{[0, 1, 2].map((i) => <div key={i} className="apps-skeleton" aria-hidden />)}</div>
          ) : empty ? (
            <EmptyState>No apps yet. Describe one in the bar above, or start from an idea below.</EmptyState>
          ) : filtered.builds.length + filtered.apps.length ? (
            <div className="apps-cards">
              {filtered.builds.map((b) => <BuildCard key={`b-${b.name}`} b={b} />)}
              {filtered.apps.map((a) => <AppCard key={a.name} a={a} who={whoOpens(admins(a.name))} />)}
            </div>
          ) : null}
          <section className="apps-ideas" aria-labelledby="apps-ideas">
            <h2 id="apps-ideas" className="apps-kicker">Start from an idea</h2>
            <div className="apps-chips">
              {IDEAS.map(([idea, hue]) => (
                <button key={idea} type="button" className="apps-chip" onClick={() => (setQ(idea), input.current?.focus())}>
                  <i style={{ background: `var(--hue-${hue})` }} aria-hidden />
                  {idea}
                </button>
              ))}
            </div>
          </section>
        </div>
        {recent.length > 0 && (
          <aside className="apps-lately" aria-labelledby="apps-lately">
            <h2 id="apps-lately" className="apps-kicker">Lately</h2>
            <ul>
              {recent.map((r) => (
                <li key={r.key}>
                  <a href={`#/apps/${r.name}`} className={r.needs ? "needs" : undefined}>
                    <i aria-hidden />
                    <span>
                      <span className="apps-lately-line"><b>{r.title}</b> {r.text}</span>
                      <time dateTime={new Date(r.at).toISOString()}>{agoLabel(new Date(r.at).toISOString())}</time>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>
    </Page>
  );
}

/** A build under way: its stage as four steps, and what it needs from the owner when it does. */
function BuildCard({ b }: { b: BuildRow }) {
  const at = STAGES.indexOf(b.stage);
  const needs = needsYou(b);
  return (
    <div className="apps-card apps-card-build">
      <Tile
        href={`#/apps/${b.name}`}
        name={b.name}
        title={b.title}
        face={<Monogram name={b.name} size={40} />}
        status={<span className={`apps-sub${needs ? " needs" : ""}`}>{needs ?? buildWords(b)}</span>}
        facts={
          <div className="apps-stages" role="img" aria-label={`Stage ${at + 1} of 4: ${STAGE_WORD[b.stage]}`}>
            {STAGES.map((s, i) => <i key={s} className={i <= at ? "on" : undefined} />)}
            {STAGES.map((s, i) => <span key={s} className={i === at ? "now" : undefined}>{STAGE_WORD[s]}</span>)}
          </div>
        }
      />
    </div>
  );
}

/** A running app: what it does, whether it's live and who may open it. */
function AppCard({ a, who }: { a: AppRow; who?: string }) {
  const s = appStatus(a);
  return (
    <div className="apps-card">
      <Tile
        href={`#/apps/${a.name}`}
        name={a.name}
        title={titleOf(a)}
        face={<Monogram name={a.name} size={40} />}
        tone={s.tone === "failed" ? "failed" : undefined}
        status={<span className={`apps-sub apps-sub-${s.tone}`}><i aria-hidden />{s.tone === "ok" && who ? `Live · ${who}` : s.word}</span>}
      >
        {a.incident?.detail ?? a.does}
      </Tile>
    </div>
  );
}
