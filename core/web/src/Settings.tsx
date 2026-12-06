import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccountsView } from "./Accounts";
import { ModelProviderPage } from "./ModelProvider";
import { SignInRequired, admin, api, type Session } from "./api";
import { PoweredBy } from "./components";
import { needsAttention, type ConnectionsData } from "./connections";
import { VIEW_CHUNKS } from "./queries";
import { useEvents } from "./events";
import { PhoneApp } from "./PhoneApp";
import { ConnectionsPage, RowsSkeleton } from "./SettingsConnections";
import { SkillsPage } from "./SettingsSkills";
import { ADVANCED_SETTINGS, CATEGORIES, PAGE_SETTINGS, type Category } from "./settings-layout";
import { SettingsCard, type RowOpts } from "./SettingsForm";
import { Changes, IN_FLIGHT, Page, Toasts } from "./settings-ui";
import type { FiledChange, SettingChange, SettingRow, SettingsData } from "./types";
import "./settings.css";
import { Banner, Button, Disclosure, FieldRow, LinkButton, Segmented, Select, StatusDot, safeHref } from "./ui";
import { THEMES, setTheme, useTheme } from "./ui/theme";
import { Steps } from "./SetupFlow";
import { clockOpts, clockText } from "./util";

// Team > Modules' own panel, loaded with its chunk only when the page opens.
const ModulesPanel = lazy(() => VIEW_CHUNKS.modules().then((m) => ({ default: m.ModulesPanel })));

const claudeCodeConnect = (origin: string) => `claude mcp add -s user --transport http aidenhq ${origin}/mcp`;
const codexConnect = (origin: string) => `codex mcp add aidenhq --url ${origin}/mcp`;
// Claude Desktop and claude.ai call from Anthropic's cloud, so they need a public https address: not a tailnet name (*.ts.net) or loopback.
const cloudReachable = (origin: string) => { const u = new URL(origin); return u.protocol === "https:" && !u.hostname.endsWith(".ts.net"); };
const mcpSteps = (origin: string) => `**Claude Code:** \`${claudeCodeConnect(origin)}\`, then \`/mcp\`, choose aidenhq, Authenticate, sign in and Allow.

**Codex CLI:** \`${codexConnect(origin)}\`

${cloudReachable(origin) ? "Claude Desktop and claude.ai connectors work here too." : "claude.ai needs public mode; Claude Code works here over the tunnel/tailnet."}`;

// Settings: categories in a side nav (a selector at phone width), each a page of grouped rows (#/settings/<category>).
// Instance settings live in git (instance.yaml): a change made here is filed as the owner's task the runner writes, and lands
// only through its apply card (docs/design/settings-changes.md). What the board owns (accounts, sign-ins, browser
// notifications) changes right here.

const GROUPS = [...new Set(CATEGORIES.map((c) => c.group))];

interface Props {
  cat: Category | null;
  /** #/settings/connections/add: Connections shows the Add connection form. */
  add?: boolean;
  mobile: boolean;
  session: Session | null;
  go: (hash: string) => void;
  onSignIn: () => void;
  can: { signIn: boolean };
}

export function SettingsView({ cat, add, mobile, session, go, onSignIn, can }: Props) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [conns, setConns] = useState<ConnectionsData | null>(null);
  const [changes, setChanges] = useState<FiledChange[]>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [toasts, setToasts] = useState<{ id: number; text: string; tone?: "ok" | "bad" }[]>([]);
  const fail = useCallback((e: unknown) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)), [onSignIn]);
  const loadConns = useCallback((fresh = false) => api.connections(fresh).then(setConns, fail), [fail]);
  const loadSettings = useCallback(() => api.settings().then(setData, fail), [fail]);
  const loadChanges = useCallback(() => api.settingsChanges().then((r) => setChanges(r.changes), () => {}), []);
  useEffect(() => {
    void loadSettings();
    void loadConns();
    void loadChanges();
  }, [loadSettings, loadConns, loadChanges]);

  // A sign-in finished in the tab its Connect opened: its tile turns Connected now.
  useEvents(["connections"], () => loadConns(true));
  // While a change is under way, follow it closely (and the connections, which come up after it); otherwise every 30 s.
  const busy = changes.some((c) => IN_FLIGHT.includes(c.stage));
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loadChanges();
      void loadConns(busy);
    }, busy ? 5_000 : 30_000);
    return () => clearInterval(t);
  }, [busy, loadChanges, loadConns]);
  // A change just went live (even one that applied before its first in-flight read): the compiled config moved, so read it again.
  const applied = useRef<Set<string> | null>(null);
  useEffect(() => {
    const now = new Set(changes.filter((c) => c.stage === "applied").map((c) => c.identifier));
    if (applied.current && [...now].some((id) => !applied.current!.has(id))) void loadSettings();
    applied.current = now;
  }, [changes, loadSettings]);

  const toast = useCallback((text: string, tone?: "ok" | "bad") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4_500);
  }, []);
  const file = useCallback(
    async (items: SettingChange[]) => {
      try {
        const { identifier } = await api.changeSettings(items);
        void loadChanges();
        return identifier;
      } catch (e) {
        if (e instanceof SignInRequired) onSignIn();
        throw e;
      }
    },
    [loadChanges, onSignIn],
  );
  const ctx = useMemo(() => ({ changes, file, toast }), [changes, file, toast]);

  const current: Category = cat ?? "general";
  const attention = conns ? needsAttention(conns, can) : false;
  const check = () => (setChecking(true), void loadConns(true).finally(() => setChecking(false)));

  return (
    <Changes.Provider value={ctx}>
      <div className={`st-shell${mobile ? " phone" : ""}`}>
        {mobile ? (
          <header className="st-phone-bar">
            {cat && (
              <button className="icon-btn" onClick={() => go("#/")} aria-label="Leave settings">
                ‹
              </button>
            )}
            <label className="st-phone-select">
              <span className="sr-only">Settings page</span>
              <select value={current} onChange={(e) => go(`#/settings/${e.target.value}`)}>
                {GROUPS.map((g) => (
                  <optgroup key={g} label={g}>
                    {CATEGORIES.filter((c) => c.group === g).map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.name}
                        {c.key === "connections" && attention ? " (needs you)" : ""}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          </header>
        ) : (
          <nav className="st-nav" aria-label="Settings">
            <div className="st-nav-title">Settings</div>
            {GROUPS.map((g) => (
              <div key={g} className="st-nav-group">
                <div className="st-nav-group-name">{g}</div>
                {CATEGORIES.filter((c) => c.group === g).map((c) => (
                  <a key={c.key} href={`#/settings/${c.key}`} className={`st-nav-item${current === c.key ? " on" : ""}`} aria-current={current === c.key ? "page" : undefined}>
                    {c.name}
                    {c.key === "connections" && attention && <span className="needs-dot" title="A connection needs you" />}
                  </a>
                ))}
              </div>
            ))}
          </nav>
        )}
        <div className="st-pane">
          {error && (
            <Banner tone="danger" action={<Button size="sm" onClick={() => (setError(""), void loadSettings(), void loadConns(true))}>Try again</Button>}>
              Couldn't load settings: {error}.
            </Banner>
          )}
          {data && !data.compiled && current !== "accounts" && (
            <Banner tone="warn">This board can't read the compiled config yet (config/paperclip.yaml): the next apply on the host mounts it.</Banner>
          )}
          <div className="st-page-in" key={current}>
            <Pane cat={current} add={add} data={data} conns={conns} session={session} onSignIn={onSignIn} can={can} checking={checking} check={check} />
          </div>
          <PoweredBy />
        </div>
        <Toasts items={toasts} />
      </div>
    </Changes.Provider>
  );
}


function Pane({ cat, add, data, conns, session, onSignIn, can, checking, check }: { cat: Category; add?: boolean; data: SettingsData | null; conns: ConnectionsData | null; session: Session | null; onSignIn: () => void; can: Props["can"]; checking: boolean; check: () => void }) {
  if (cat === "accounts") return session ? <div className="st-embedded"><AccountsView session={session} onSignIn={onSignIn} /></div> : null;
  if (cat === "model") return <ModelProviderPage session={session} onSignIn={onSignIn} />;
  if (cat === "connections") return <ConnectionsPage conns={conns} can={can} refresh={checking} onRefresh={check} add={add} onSignIn={onSignIn} />;
  if (cat === "modules")
    return (
      <div className="st-embedded">
        <div className="mods page wide">
          <Suspense fallback={<RowsSkeleton />}>
            <ModulesPanel onSignIn={onSignIn} can={can} />
          </Suspense>
        </div>
      </div>
    );
  const title = CATEGORIES.find((c) => c.key === cat)!.name;
  if (!data)
    return (
      <Page title={title} sub="Loading…">
        <RowsSkeleton />
      </Page>
    );
  const find = (keys: readonly string[]) => keys.map((k) => data.settings.find((s) => s.key === k)).filter((s): s is SettingRow => Boolean(s));
  const rows = (page: keyof typeof PAGE_SETTINGS) => find(PAGE_SETTINGS[page]);
  const card = (page: keyof typeof PAGE_SETTINGS, opts?: Record<string, RowOpts>) => <SettingsCard rows={rows(page)} all={data.settings} opts={opts} />;
  switch (cat) {
    case "general": {
      const [who, display] = [rows("general").slice(0, 2), rows("general").slice(2)];
      return (
        <Page title="General" sub="Who you are to your agents, and how the board looks to you.">
          <div className="st-general">
            <section className="st-group">
              <header className="st-group-head"><h2>Profile</h2></header>
              <SettingsCard
                rows={who}
                all={data.settings}
                opts={{
                  owner_name: { sub: "Handbooks say “the owner”; one line names you." },
                  // `owner_email` constrains setup (kernel/src/accounts.ts), it does not rename an existing account: shown read-only as
                  // the account's real sign-in email, never an editable row whose save changes nothing about the login.
                  owner_email: {
                    sub: "Your board sign-in: the account setup created. To change it, make a new account and reset setup (ops/setup.sh --reset).",
                    readonly: data.owner.account?.email ?? (typeof find(["owner_email"])[0]?.value === "string" ? String(find(["owner_email"])[0]!.value) : "—"),
                  },
                }}
              />
            </section>
            <section className="st-group">
              <header className="st-group-head"><h2>Display</h2></header>
              <SettingsCard
                rows={display}
                all={data.settings}
                lead={<ThemeRow />}
                opts={{
                  timezone: { sub: `Schedules, spend limits and your day reset at midnight here. The board's own Today and Tomorrow use ${data.instance.boardTimezone}.`, control: (v, set) => <TimezoneInput value={String(v ?? "")} set={set} /> },
                  time_format: { sub: "How times read on the board and in what the agents say.", labels: { "12h": "8:00 PM", "24h": "20:00" } },
                }}
              />
            </section>
          </div>
        </Page>
      );
    }
    case "notifications":
      return <NotificationsPage rows={rows("notifications")} all={data.settings} conns={conns} installed={data.channels ?? []} owner={session?.account?.owner === true} onSignIn={onSignIn} />;
    case "skills":
      return <SkillsPage data={data} />;
    case "autonomy":
      return <AutonomyPage data={data} card={card("autonomy", { autonomy: { sub: "How much of Tier 1 the AI reviewer decides.", labels: { off: "Off", tier0: "Tier 0", full: "Full" } } })} />;
    case "spend":
      return (
        <Page title="Spend" sub="The model gateway refuses a call that would take the whole install past either install limit (a day, or a calendar month: midnight in your timezone), and a task that would pass its own limit. All in USD.">
          {card("spend", {
            spend_day_usd: { sub: "Across every agent, per day.", prefix: "$" },
            spend_month_usd: { sub: "Across every agent, per calendar month.", prefix: "$" },
            task_usd: { sub: "One task and everything it delegates.", prefix: "$" },
          })}
        </Page>
      );
    case "updates":
      return <UpdatesPage data={data} />;
    case "access":
      return (
        <Page title="Board access" sub="How this board is reached from outside the server.">
          <SettingsCard
            rows={rows("access")}
            advanced={find(ADVANCED_SETTINGS.access)}
            all={data.settings}
            opts={{
              exposure: { sub: "Public, a tailnet, a Cloudflare tunnel, or this machine only.", labels: { public: "Public", tailscale: "Tailnet", cloudflare: "Cloudflare", local: "Local" } },
              computers_max: { sub: "How many agent jobs run at once, 1 to 64.", min: 1, max: 64 },
            }}
            trail={
              <div className="st-set-full">
                <Disclosure summary="Connect your Claude">
                  <p className="st-hint">Your own Claude can check status, talk to Aiden, change settings and decide approvals as you, and can help finish anything you skipped in setup.</p>
                  <Steps text={mcpSteps(location.origin)} />
                </Disclosure>
              </div>
            }
          />
        </Page>
      );
    case "backups":
      return (
        <Page title="Backups" sub="Every night the server keeps a local backup. An off-host repository keeps a copy that survives losing the machine.">
          {card("backups", { backup_repository: { sub: "A restic repository, for example a storage box. Empty means no off-host backup.", placeholder: "sftp://user@host:23/aidenhq" } })}
        </Page>
      );
  }
}

// ------------------------------------------------------------------ pages

// This browser's theme: applied the moment it is picked and kept in the browser, so it never goes through a saved change.
// The row holds both controls and a container query shows one: the segmented choice, or a dropdown where the row is narrow.
function ThemeRow() {
  const theme = useTheme();
  return (
    <div className="st-theme">
      <FieldRow title="Theme" help="This browser">
        <Segmented value={theme} label="Theme" options={THEMES} onChange={setTheme} />
        <Select className="st-theme-select" value={theme} options={THEMES} onChange={setTheme} aria-label="Theme" />
      </FieldRow>
    </div>
  );
}

/** A timezone: type it or pick one the browser knows. */
function TimezoneInput({ value, set }: { value: string; set: (v: string) => void }) {
  const zones = useMemo(() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } }, []);
  return (
    <>
      <input className="ui-input" list="st-zones" value={value} onChange={(e) => set(e.target.value)} spellCheck={false} aria-label="Timezone" placeholder="Europe/London" />
      <datalist id="st-zones">{zones.map((z) => <option key={z} value={z} />)}</datalist>
    </>
  );
}

function AutonomyPage({ data, card }: { data: SettingsData; card: React.ReactNode }) {
  return (
    <Page title="Autonomy" sub="Every write (a push, merge, apply, deploy or outbound message) is an approval record. Code sets each one's tier; autonomy says how much of Tier 1 the AI reviewer decides.">
      <div className="st-tiers">
        <div className="st-tier">
          <span className="st-tier-n">Tier 0</span>
          <p>Safe writes run at once and are recorded.</p>
        </div>
        <div className="st-tier">
          <span className="st-tier-n">Tier 1</span>
          <p>The AI reviewer decides when autonomy is full; otherwise you do.</p>
        </div>
        <div className="st-tier">
          <span className="st-tier-n">Tier 2</span>
          <p>Always yours: one tap in Approvals or Telegram, or an exact typed reply.</p>
        </div>
      </div>
      <p className="st-note">{data.approvals.pending ? <><a href="#/">{data.approvals.pending} waiting on you</a> on Home.</> : "Nothing is waiting on you."}</p>
      {card}
    </Page>
  );
}

const TRANSPORT_NAMES: Record<string, string> = { slack: "Slack", "channel-telegram": "Telegram", "channel-push": "Phone app", whatsapp: "WhatsApp" };
const transportName = (id: string) => TRANSPORT_NAMES[id] ?? id.replace(/^channel-/, "").replace(/^./, (c) => c.toUpperCase());

/** The channels a message tries, in order: move one up or down, take one out, add one back. */
function OrderControl({ value, set, candidates, ready, owner, onSignIn }: { value: string[]; set: (v: string[]) => void; candidates: string[]; ready: (id: string) => boolean | undefined; owner: boolean; onSignIn: () => void }) {
  // Each channel's own test (the phone app has its own, above): a message to that channel alone, whatever the order.
  const [tests, setTests] = useState<Record<string, string>>({});
  const test = async (id: string) => {
    const say = (m: string) => setTests((t) => ({ ...t, [id]: m }));
    say("Sending…");
    try {
      const r = await api.notifyTest(id);
      say(r.sent ? `Sent to ${transportName(id)}.${r.note ? ` ${r.note}` : ""}` : `Not sent: ${r.off ? "not set up yet" : (r.reason ?? "it wasn't delivered")}.`);
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      say(`Not sent: ${(e as Error).message}.`);
    }
  };
  const move = (i: number, d: number) => { const n = [...value]; [n[i], n[i + d]] = [n[i + d]!, n[i]!]; set(n); };
  const rest = candidates.filter((c) => !value.includes(c));
  return (
    <div className="st-order">
      <ol>
        {value.map((id, i) => (
          <li key={id}>
            <span className="st-order-n">{i + 1}</span>
            <span className="st-order-name">{transportName(id)}</span>
            <StatusDot tone={ready(id) === undefined ? "idle" : ready(id) ? "ok" : "needs"}>{ready(id) === undefined ? "" : ready(id) ? "set up" : "not set up"}</StatusDot>
            <button type="button" className="st-order-btn" aria-label={`Move ${transportName(id)} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button type="button" className="st-order-btn" aria-label={`Move ${transportName(id)} down`} disabled={i === value.length - 1} onClick={() => move(i, 1)}>↓</button>
            <button type="button" className="st-order-btn" aria-label={`Remove ${transportName(id)}`} onClick={() => set(value.filter((x) => x !== id))}>×</button>
            {owner && id !== "channel-push" && <span className="st-order-send"><Button variant="quiet" disabled={tests[id] === "Sending…"} onClick={() => void test(id)}>Send a test</Button></span>}
            {tests[id] && <span className="st-order-test" role="status">{tests[id]}</span>}
          </li>
        ))}
      </ol>
      {rest.length > 0 && (
        <Select value="" aria-label="Add a channel" options={[["", "Add a channel…"], ...rest.map((c) => [c, transportName(c)] as const)]} onChange={(c) => c && set([...value, c])} />
      )}
    </div>
  );
}

function NotificationsPage({ rows, all, conns, installed, owner, onSignIn }: { rows: SettingRow[]; all: SettingRow[]; conns: ConnectionsData | null; installed: string[]; owner: boolean; onSignIn: () => void }) {
  // Each channel module's health says which of its channels are set up, by channel id (the module name minus `channel-`:
  // channel-telegram: telegram, voice; channel-push: push; slack: slack).
  const probes = (conns?.connections ?? []).map((c) => c.probe?.channels).filter(Boolean);
  const channels = probes.length ? (Object.assign({}, ...probes) as Record<string, boolean>) : undefined;
  const ready = (id: string) => (channels ? Boolean(channels[id.replace(/^channel-/, "")]) : undefined);
  const transports = rows.find((r) => r.key === "notify_transports");
  // Every channel offered: each installed channel module (the catalog's, never the default order as a catalog) and the
  // saved order, so a channel the owner saved before removing its module stays visible to remove. A compile from before the
  // catalog carried channels has none: the default order stands in, as the picker offered before.
  const offered = installed.length ? installed : ([transports?.default] as unknown[]).flat().filter((x): x is string => typeof x === "string");
  const candidates = [...new Set([...offered, ...([transports?.value] as unknown[]).flat()].filter((x): x is string => typeof x === "string"))];
  const opts: Record<string, RowOpts> = {
    notify_transports: { wide: true, sub: "Tried in this order: the first one set up that delivers a message gets it.", control: (v, set) => <OrderControl value={(v as string[]) ?? []} set={set} candidates={candidates} ready={ready} owner={owner} onSignIn={onSignIn} /> },
    notify_fyi: { sub: "News to read later. Decisions, results and alerts always reach you.", labels: { send: "Send", mute: "Mute" } },
    summon: { sub: "Let your own chats summon an agent." },
    agent_signature: { sub: "The line every message an agent sends ends with; {agent} is its name.", required: true },
  };
  return (
    <Page title="Notifications" sub="Where Aiden and the agents reach you, and where you can tap approvals.">
      <PhoneApp owner={owner} onSignIn={onSignIn} />
      <SettingsCard
        rows={rows}
        all={all}
        opts={opts}
      />
    </Page>
  );
}

// Release updates (docs/design/release-updates.md): the release this server runs, the one available with what changed, and
// Update now or Re-apply, which are the kernel's own page (an owner tap happens there, never on the board).
function UpdatesPage({ data }: { data: SettingsData }) {
  const u = data.updates;
  const when = (t: string | null) => (t ? new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", ...clockOpts() }) : "never");
  const a = u?.available;
  const i = data.instance;
  const auto = data.settings.find((s) => s.key === "auto_update");
  // What the pin actually runs: its kernel fork when it names one, so an applied fork is not shown as the pin unapplied.
  const eff = u?.current ? u.current.kernel ?? u.current.product : undefined;
  const run: { name: string | null; product: string } | null = u?.running ?? (u?.current && eff ? { name: u.current.name, product: eff } : null);
  const differs = u?.differs === true;
  const pinned = u?.current && run?.name !== u.current.name ? u.current.name : "The pinned update";
  // "Didn't install" only when the pin's own apply failed (a rollback also leaves it behind); its reason when that is a short
  // sentence (an apply's outcome with its log is not).
  // A re-apply records the pin by its commit, a release apply by its name. A failed main-commit move (or re-apply) is that
  // commit's, never the release's: the release it moved from was installed, and what waits to be applied again is the commit.
  const commit = u?.last && /^[0-9a-f]{40}$/.test(u.last.release) && u.current?.product === u.last.release ? u.last.release : null;
  const failed = differs && u?.last?.outcome === "failed" && (commit !== null || u.last.release === u.current?.name);
  const why = failed && u?.last?.why && !/[`*\n]|[0-9a-f]{9}/.test(u.last.why) ? u.last.why.replace(/\.$/, "") : null;
  const state = failed ? "didn't install" : "isn't running here";
  const target = commit ? `main commit ${commit.slice(0, 12)}` : pinned;
  // A move recorded by its commit reads as that commit (no bare 40-character sha in a sentence).
  const moved = u?.last ? (/^[0-9a-f]{40}$/.test(u.last.release) ? `main commit ${u.last.release.slice(0, 12)}` : u.last.release) : "";
  const name = differs ? run?.name : (run?.name ?? u?.current?.name);
  const sha = run?.product ?? i.product;
  return (
    <Page title="Updates" sub={u ? `Checked ${when(u.checkedAt)}.` : "This server's product is pinned by hand: a newer one is a change to instance.yaml's product: pin."}>
      {differs && (
        <Banner tone="warn" action={<LinkButton variant="primary" size="sm" href={`${admin.url}/updates`}>{target === "The pinned update" ? "Re-apply" : `Re-apply ${target}`}</LinkButton>}>
          {target} {state}{why ? ` (${why})` : ""}. This server is still on {run?.name ?? "an earlier version"}.
        </Banner>
      )}
      {u && a && !differs && (
        <Banner action={<LinkButton variant="primary" size="sm" href={`${admin.url}/updates`}>Update now</LinkButton>}>
          AidenHQ {a.name} is available.{" "}
          {u.auto ? `It installs tonight between ${clockText(2)} and ${clockText(5)} (${u.timezone ?? "UTC"}).` : "Auto-updates are off: install it when you're ready."}
        </Banner>
      )}
      {u && a && a.notes.length > 0 && (
        <div className="st-note">
          <ul>
            {a.notes.map((n, k) => (
              <li key={k}>{n}</li>
            ))}
          </ul>
          <a href={safeHref(a.compare)} target="_blank" rel="noreferrer">
            Every change since {u.current?.name}
          </a>
        </div>
      )}
      {u?.last && !differs && (
        <p className="st-note">
          Last update: {moved} {u.last.outcome === "installed" ? "installed" : "didn't install"}, {when(u.last.at)}.
        </p>
      )}
      <SettingsCard
        rows={auto ? [auto] : []}
        all={data.settings}
        opts={{ auto_update: { sub: "New releases install by themselves overnight; turn it off to install when you choose.", labels: { on: "On", off: "Off" } } }}
        lead={
          <FieldRow title="Version" help={!u ? "Pinned by hand." : u.error ? `Update check: ${u.error}` : differs ? `${target} ${state}.${a ? ` ${a.name} is available.` : ""}` : a ? `${a.name} is available.` : "Up to date."}>
            <span className="st-versions">
              {name && <b>{name}</b>}
              {sha ? <code title={sha}>{sha.slice(0, 12)}</code> : <span className="muted">unknown</span>}
              <span className="muted">last change {when(i.lastChangeAt)}</span>
            </span>
          </FieldRow>
        }
        trail={
          u ? (
            <FieldRow title="Update now" help="Install the newest release now, on the kernel's own page.">
              <LinkButton href={`${admin.url}/updates`}>Update now</LinkButton>
            </FieldRow>
          ) : undefined
        }
      />
    </Page>
  );
}
