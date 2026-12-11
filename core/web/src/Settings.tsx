import { useEffect, useMemo, useRef, useState } from "react";
import { AccountsView } from "./Accounts";
import { AuditView } from "./Audit";
import { accountApi } from "./kernel-account";
import { PoweredBy } from "./components";
import { ModelProviderPage } from "./ModelProvider";
import { SignInRequired } from "./kernel";
import { pushApi } from "./kernel-push";
import { PhoneApp } from "./PhoneApp";
import { QUERIES, useQuery } from "./queries";
import { AutonomyPage, SkillsPage, SpendPage } from "./SettingsAgents";
import { settingsApi } from "./kernel-settings";
import { SettingsCard, History, pick, type RowOpts } from "./SettingsForm";
import { ADVANCED_SETTINGS, CATEGORIES, PAGE_SETTINGS, type Category } from "./settings-layout";
import { Page, useSettingsRead, type SettingsHook } from "./settings-ui";
import "./settings.css";
import { Banner, Button, Disclosure, FieldRow, Segmented, Select, StatusDot, safeHref } from "./ui";
import { THEMES, setTheme, useTheme } from "./ui/theme";
import { useEvents } from "./events";
import { clockTime } from "./util";

// Settings: categories in a side nav (a selector at phone width), each a page of cards (#/settings/<category>). A card
// keeps one draft and one Save: the change is live at once, with a receipt and Undo, and the page's History lists the last
// ones. What needs the host (a timezone, board access) says Applying until it has.

const GROUPS = [...new Set(CATEGORIES.map((c) => c.group))];

const claudeCodeConnect = (origin: string) => `claude mcp add -s user --transport http aidenhq ${origin}/mcp`;
const codexConnect = (origin: string) => `codex mcp add aidenhq --url ${origin}/mcp`;

interface Props {
  cat: Category | null;
  mobile: boolean;
  go: (hash: string) => void;
  onSignIn: () => void;
}

export function SettingsView({ cat, mobile, go, onSignIn }: Props) {
  const current: Category = cat ?? "general";
  const settings = useSettingsRead("core", onSignIn);
  return (
    <div className={`st-shell${mobile ? " phone" : ""}`}>
      {mobile ? (
        <header className="st-phone-bar">
          {cat && <button className="icon-btn" onClick={() => go("#/")} aria-label="Leave settings">‹</button>}
          <label className="st-phone-select">
            <span className="sr-only">Settings page</span>
            <select value={current} onChange={(e) => go(`#/settings/${e.target.value}`)}>
              {GROUPS.map((g) => (
                <optgroup key={g} label={g}>
                  {CATEGORIES.filter((c) => c.group === g).map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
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
                <a key={c.key} href={`#/settings/${c.key}`} className={`st-nav-item${current === c.key ? " on" : ""}`} aria-current={current === c.key ? "page" : undefined}>{c.name}</a>
              ))}
            </div>
          ))}
        </nav>
      )}
      <div className="st-pane">
        {settings.error && (
          <Banner tone="danger" action={<Button size="sm" onClick={() => void settings.reload()}>Try again</Button>}>
            Couldn't load settings: {settings.error}.
          </Banner>
        )}
        <div className="st-page-in" key={current}>
          <Pane cat={current} settings={settings} onSignIn={onSignIn} />
        </div>
        <PoweredBy />
      </div>
    </div>
  );
}

function Pane({ cat, settings, onSignIn }: { cat: Category; settings: SettingsHook; onSignIn: () => void }) {
  const session = useQuery(QUERIES.session, onSignIn);
  const board = useQuery(QUERIES.board, onSignIn);
  const owner = session.data?.role === "owner";
  const { data, reload } = settings;
  const rows = data?.rows ?? [];
  const title = CATEGORIES.find((c) => c.key === cat)!.name;
  const models = useMemo(() => [...new Set((board.data?.assignees ?? []).flatMap((a) => (a.model ? [a.model] : [])))], [board.data]);
  // The email the owner signs in with: General shows it when the owner_email setting holds none.
  const [signInEmail, setSignInEmail] = useState<string | null>(null);
  useEffect(() => {
    if (cat === "general" && owner) void accountApi.people().then((r) => setSignInEmail(r.people.find((p) => p.role === "owner")?.email ?? null), () => {});
  }, [cat, owner]);
  if (cat === "accounts") return session.data ? <AccountsView session={session.data} onSignIn={onSignIn} /> : null;
  if (cat === "audit") return <AuditView onSignIn={onSignIn} />;
  if (cat === "model") return <ModelProviderPage owner={owner} models={models} settings={settings} onSignIn={onSignIn} />;
  if (cat === "autonomy") return <AutonomyPage settings={settings} onSignIn={onSignIn} />;
  if (cat === "skills") return <SkillsPage settings={settings} onSignIn={onSignIn} />;
  if (cat === "spend") return <SpendPage settings={settings} spend={board.data?.spend ?? null} onSignIn={onSignIn} />;
  if (!data) return <Page title={title} sub="Loading…"><p className="muted">Loading…</p></Page>;
  const card = (page: keyof typeof PAGE_SETTINGS, opts?: Record<string, RowOpts>, extra?: Partial<React.ComponentProps<typeof SettingsCard>>) => (
    <SettingsCard rows={pick(rows, PAGE_SETTINGS[page])} reload={reload} onSignIn={onSignIn} opts={opts} {...extra} />
  );
  const history = (page: keyof typeof PAGE_SETTINGS) => <History rows={pick(rows, PAGE_SETTINGS[page])} revisions={data.revisions} reload={reload} onSignIn={onSignIn} />;
  switch (cat) {
    case "general": {
      const all = pick(rows, PAGE_SETTINGS.general);
      const email = all.find((r) => r.key === "setting:owner_email");
      return (
        <Page title="General" sub="Who you are to your agents, and how the board looks to you.">
          <div className="st-general">
            <section className="st-group">
              <header className="st-group-head"><h2>Profile</h2></header>
              <SettingsCard
                rows={all.slice(0, 2)}
                reload={reload}
                onSignIn={onSignIn}
                opts={{
                  owner_name: { sub: "Handbooks say “the owner”; this is the name they use for you." },
                  owner_email: { sub: "Your board sign-in. Ask Aiden how to change it.", readonly: typeof email?.value === "string" && email.value ? email.value : signInEmail ?? "—" },
                }}
              />
            </section>
            <section className="st-group">
              <header className="st-group-head"><h2>Display</h2></header>
              <SettingsCard
                rows={all.slice(2)}
                reload={reload}
                onSignIn={onSignIn}
                lead={<ThemeRow />}
                opts={{
                  timezone: { sub: `Schedules, spend limits and your day reset at midnight here. Today and Tomorrow on the board use ${board.data?.timezone ?? "the board's timezone"}.`, control: (v, set) => <TimezoneInput value={String(v ?? "")} set={set} /> },
                  time_format: { sub: "How times read on the board and in what the agents say.", labels: { "12h": "8:00 PM", "24h": "20:00" } },
                }}
              />
            </section>
            {history("general")}
          </div>
        </Page>
      );
    }
    case "notifications":
      return <NotificationsPage core={settings} owner={owner} onSignIn={onSignIn} />;
    case "updates":
      return (
        <Page title="Updates" sub="Whether new releases install by themselves.">
          {card("updates", { auto_update: { sub: "New releases install overnight; turn it off to install when you choose.", labels: { on: "On", off: "Off" } } })}
          {owner && <VersionRow onSignIn={onSignIn} />}
          {owner && <RefusedUpdateRow onSignIn={onSignIn} />}
          {history("updates")}
        </Page>
      );
    case "access":
      return (
        <Page title="Board access" sub="How this board is reached from outside the server.">
          {card(
            "access",
            { exposure: { sub: "Public, a tailnet, a Cloudflare tunnel, or this machine only.", labels: { public: "Public", tailscale: "Tailnet", cloudflare: "Cloudflare", local: "Local", gateway: "Hosted" } }, computers_max: { sub: "How many agent jobs run at once, 1 to 64." } },
            {
              advanced: pick(rows, ADVANCED_SETTINGS.access),
              trail: (
                <div className="st-set-full">
                  <Disclosure summary="Connect your Claude">
                    <p className="st-hint">Your own Claude can check status, talk to Aiden, change settings and decide approvals as you.</p>
                    <ol className="st-steps-list">
                      <li>Claude Code: <code>{claudeCodeConnect(location.origin)}</code>, then <code>/mcp</code>, choose aidenhq, Authenticate and Allow.</li>
                      <li>Codex CLI: <code>{codexConnect(location.origin)}</code></li>
                    </ol>
                  </Disclosure>
                </div>
              ),
            },
          )}
          {history("access")}
        </Page>
      );
  }
}

/** This browser's theme: applied the moment it is picked and kept in the browser, so it never goes through a save. */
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
      const r = await pushApi.test(id);
      say(r.sent ? `Sent to ${transportName(id)}.` : `Not sent: ${r.off ? "not set up yet" : (r.reason ?? "it wasn't delivered")}.`);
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
      {rest.length > 0 && <Select value="" aria-label="Add a channel" options={[["", "Add a channel…"], ...rest.map((c) => [c, transportName(c)] as const)]} onChange={(c) => c && set([...value, c])} />}
    </div>
  );
}

/** Where Aiden and the agents reach you: the channel order and FYI mute, summoning and the signature (the core's settings). */
function NotificationsPage({ core, owner, onSignIn }: { core: SettingsHook; owner: boolean; onSignIn: () => void }) {
  const rows = core.data ? pick(core.data.rows, PAGE_SETTINGS.notifications) : [];
  // Which installed channels can send now: the dot beside each; unknown (no dot) until the kernel answers.
  const [up, setUp] = useState<Record<string, boolean> | undefined>(undefined);
  const readChannels = () => {
    if (owner) pushApi.channels().then((r) => setUp(Object.fromEntries(r.channels.map((c) => [c.module, c.up]))), (e) => e instanceof SignInRequired && onSignIn());
  };
  useEffect(readChannels, [owner]);
  useEvents(["connections"], readChannels);
  const ready = (id: string) => (up ? (up[id] ?? false) : undefined);
  const transports = rows.find((r) => r.key === "setting:channels");
  const candidates = [...new Set([...([transports?.default] as unknown[]).flat(), ...([transports?.value] as unknown[]).flat()].filter((x): x is string => typeof x === "string"))];
  return (
    <Page title="Notifications" sub="Where Aiden and the agents reach you, and where you can tap approvals.">
      <PhoneApp owner={owner} onSignIn={onSignIn} />
      {core.data && (
        <>
          <SettingsCard
            rows={rows}
            reload={core.reload}
            onSignIn={onSignIn}
            opts={{
              channels: { wide: true, sub: "Tried in this order: the first one set up that delivers a message gets it.", control: (v, set) => <OrderControl value={Array.isArray(v) ? v.map(String) : []} set={set} candidates={candidates} ready={ready} owner={owner} onSignIn={onSignIn} /> },
              notify_fyi: { sub: "News to read later. Decisions, results and alerts always reach you.", labels: { send: "Send", mute: "Mute" } },
              summon: { sub: "Let your own chats summon an agent.", labels: { on: "On", off: "Off" } },
              agent_signature: { sub: "The line every message an agent sends ends with; {agent} is its name.", required: true },
            }}
          />
          <History rows={rows} revisions={core.data.revisions} reload={core.reload} onSignIn={onSignIn} />
        </>
      )}
    </Page>
  );
}

/** The running version, whether a newer one is available, and Update now (the owner's own request: whatever the hour, even with automatic updates off). */
function VersionRow({ onSignIn }: { onSignIn: () => void }) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof settingsApi.updateStatus>> | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // After Update now is accepted the row reads the updater again until that run settles (finishes or fails): the outcome is the
  // status, not the acknowledgment. `seen`: the run has been seen under way; one never seen within 30 s had already settled.
  const run = useRef<{ seen: boolean; at: number } | undefined>(undefined);
  const read = () =>
    settingsApi.updateStatus().then(
      (r) => {
        setStatus(r);
        setError(null);
        const watching = run.current;
        if (!watching) return;
        if (r && !r.settled) watching.seen = true;
        else if (watching.seen || Date.now() - watching.at > 30_000) (run.current = undefined, setSaid(null));
      },
      (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)),
    );
  useEffect(() => void read(), []);
  // Saving or undoing the automatic-updates setting changes what the banner promises.
  // The release that settled, the updater's alert or a problem an update found change the row too.
  useEvents(["settings", "updates"], () => void read());
  useEffect(() => {
    if (!said?.startsWith("updating")) return;
    const timer = setInterval(() => void read(), 4_000);
    // An update that neither settles nor shows in ten minutes stops being waited for.
    const stop = setTimeout(() => (run.current = undefined, setSaid(null)), 600_000);
    return () => (clearInterval(timer), clearTimeout(stop));
  }, [said]);
  if (status === undefined && !error) return null;
  // No updater (a development build): nothing to say or press.
  if (status === null) return null;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const asked = (await settingsApi.updateNow()).said;
      run.current = asked.startsWith("updating") ? { seen: false, at: Date.now() } : undefined;
      setSaid(asked);
      await read();
    } catch (e) {
      if (e instanceof SignInRequired) return onSignIn();
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const help = error ?? said ?? (status?.error ? `The last update failed: ${status.error}` : status?.available ? `${status.available.release} is available${status.available.notes.length ? `: ${status.available.notes[0]}` : ""}.` : "You are up to date.");
  const notes = status?.available?.notes ?? [];
  const available = status?.available;
  // The install night, as the owner's clock reads it in their own zone.
  const hour = (h: number) => clockTime(new Date(Date.UTC(2000, 0, 1, h)), "UTC");
  const last = status?.last;
  return (
    <section className="st-group">
      <header className="st-group-head"><h2>Version</h2></header>
      {status && available && (
        <Banner>
          {available.release} is available.{" "}
          {status.auto ? `Once the reviewer approves it, it installs overnight between ${hour(status.window.from)} and ${hour(status.window.to)} (${status.timezone}).` : "Automatic updates are off: install it when you are ready."}
        </Banner>
      )}
      <div className="st-rows">
        <FieldRow title={status?.running ?? "Not known yet"} help={help}>
          <Button variant={status?.available ? "primary" : undefined} onClick={() => void go()} disabled={busy || !status}>{busy ? "Updating…" : "Update now"}</Button>
        </FieldRow>
        {last && (
          <FieldRow title="Last update" help={`${last.release} ${last.outcome === "installed" ? "installed" : "did not finish installing"}${last.at ? `, started ${new Date(last.at).toLocaleString(undefined, { month: "short", day: "numeric" })} ${clockTime(last.at)}` : ""}${last.why ? `: ${last.why}` : "."}`} />
        )}
      </div>
      {available && (
        <Disclosure summary={`What's in ${available?.release}`}>
          <ul className="st-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>
          <a href={safeHref(available.compare)} target="_blank" rel="noopener noreferrer">Every change since {status?.running}</a>
        </Disclosure>
      )}
    </section>
  );
}

/** The update the reviewer refused, with Retry: the loop re-runs that release through the review as the owner's own request. */
function RefusedUpdateRow({ onSignIn }: { onSignIn: () => void }) {
  const [refused, setRefused] = useState<{ release: string; manifestSha256: string; reason: string; at: string } | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    settingsApi.refusedUpdate().then(
      (r) => live && setRefused(r),
      (e) => (e instanceof SignInRequired ? onSignIn() : live && setError((e as Error).message)),
    );
    return () => void (live = false);
  }, [onSignIn]);
  if (refused === undefined && !error) return null;
  if (!refused && !said && !error) return null;
  const retry = async () => {
    if (!refused) return;
    setBusy(true);
    setError(null);
    try {
      const r = await settingsApi.retryUpdate(refused.manifestSha256);
      setSaid(r.said);
      // The updater may not have started it (busy, refused again): read the refusal again, so Retry stays only while it stands.
      setRefused(await settingsApi.refusedUpdate());
    } catch (e) {
      if (e instanceof SignInRequired) return onSignIn();
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="st-group">
      <header className="st-group-head"><h2>Refused update</h2></header>
      <div className="st-rows">
        <FieldRow title={refused ? refused.release : "Update"} help={error ?? said ?? (refused ? `Refused: ${refused.reason}. Retry re-runs it as your own request; the reviewer still reads it.` : "The retry is running; this page updates when it is done.")}>
          <Button onClick={() => void retry()} disabled={busy || !refused}>{busy ? "Retrying…" : "Retry"}</Button>
        </FieldRow>
      </div>
    </section>
  );
}
