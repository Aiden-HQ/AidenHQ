// Settings > Connections: tiles, what needs you first (with Connect, Reconnect or Set up on the tile), then what is connected,
// then what is built in; a tile opens its dialog (state, grants, health, Google accounts). Connect is one click (Connect.tsx).
import { useEffect, useState } from "react";
import { api, type Redo, type TestResult } from "./api";
import { ConnectButton, ConnectDialog, GoogleButton, GoogleConnect, RedoLinks } from "./Connect";
import { OrganisationPicker } from "./Organisation";
import { STATUS_LABEL, connectionStatus, displayName, sourceStatus, type ConnectionRow, type ConnectionsData, type Status, type Verdict } from "./connections";
import { Group, Page, Row } from "./settings-ui";
import { SetupButton, useFlows } from "./SetupButton";
import { SignInAccounts } from "./SignInAccounts";
import { SignInLines, linesNeeding } from "./SignInLines";
import { Banner, Button, Dialog, LinkButton, Section, StatusDot, Tile, TileGrid, type StatusTone } from "./ui";
import { AddConnection } from "./AddConnection";
import type { AgentChoice, ListedConnection } from "../../src/listed-connections";
import { ListedDialog, ListedSection, useListed } from "./ListedConnections";
import { clockOpts } from "./util";

type Can = { signIn: boolean };
const TONE: Record<Status, StatusTone> = { connected: "ok", not_connected: "idle", signed_out: "needs", error: "failed", not_configured: "idle", unknown: "idle", builtin: "info" };
const NEEDS: Status[] = ["error", "signed_out", "not_configured", "unknown"];
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", ...clockOpts() }) : "never");

/** The hash's query: `connect=<id>[&error=…]` opens that connection's Connect (an old link, or a sign-in that failed); `connected=<id>`: this tab was opened for a sign-in that just landed. */
const asked = () => new URLSearchParams(location.hash.split("?")[1] ?? "");
/** A failed sign-in's step to redo (`redo=<step>&redolink=<url>`). */
const redoOf = (q: URLSearchParams): Redo | null => (q.get("redo") && q.get("redolink") ? { step: q.get("redo")!, link: q.get("redolink")! } : null);

export function ConnectionsPage({ conns, can, refresh, onRefresh, add, onSignIn }: { conns: ConnectionsData | null; can: Can; refresh: boolean; onRefresh: () => void; add?: boolean; onSignIn: () => void }) {
  const [q, setQ] = useState(asked);
  const [listed, reloadListed] = useListed();
  // The address's query is read again when the address moves (Add connection saves back to this page with `open` or `saved`).
  useEffect(() => {
    const on = () => setQ(asked());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const [opened, setOpened] = useState<string | null>(null);
  // `open=<name>` (just saved) and `connect=<name>` (a sign-in that failed) open that added connection's dialog.
  const openWanted = q.get("open") ?? (listed?.connections.some((c) => c.origin === "form" && c.name === q.get("connect")) ? q.get("connect") : null);
  useEffect(() => {
    if (openWanted) setOpened(openWanted);
  }, [openWanted]);
  const done = q.get("connected");
  // The tab the board opened for the sign-in closes itself; the one that pressed Connect has turned Connected meanwhile.
  useEffect(() => {
    if (done) window.close();
  }, [done]);
  const clear = () => (history.replaceState(null, "", "#/settings/connections"), setQ(new URLSearchParams()));
  if (add) {
    const back = (name?: string, signIn?: boolean) => { location.hash = `#/settings/connections${name ? `?${signIn ? "open" : "saved"}=${name}` : ""}`; };
    return <AddConnection key={location.hash} prefill={asked()} onDone={(name, signIn) => { reloadListed(); onRefresh(); back(name, signIn); }} onCancel={() => back()} onSignIn={onSignIn} />;
  }
  if (!conns) return <Page title="Connections" sub="Loading…"><RowsSkeleton /></Page>;
  const rows = conns.connections.map((r) => ({ r, v: connectionStatus(r, can) })).sort((a, b) => NEEDS.indexOf(a.v.status) - NEEDS.indexOf(b.v.status) || displayName(a.r.name).localeCompare(displayName(b.r.name)));
  const needs = rows.filter((x) => NEEDS.includes(x.v.status));
  const ok = rows.filter((x) => x.v.status === "connected");
  const idle = rows.filter((x) => x.v.status === "not_connected");
  const built = rows.filter((x) => x.v.status === "builtin");
  // A ?connect= link opens one dialog: the row whose sign-in it names, else the row of that name.
  const want = q.get("connect");
  const target = want ? (rows.find((x) => x.r.signIn?.id === want) ?? rows.find((x) => x.r.name === want))?.r.name : undefined;
  const tiles = (list: typeof rows) => (
    <TileGrid>
      {list.map(({ r, v }) => (
        <ConnectionTile key={r.name} r={r} v={v} can={can} shipped={listed?.connections.find((c) => c.origin === "module" && c.name === r.name)} agents={listed?.agents ?? []} connect={target === r.name ? { error: q.get("error"), account: q.get("account"), clientId: q.get("client_id"), redo: redoOf(q) } : undefined} onAsked={clear} onRefresh={onRefresh} />
      ))}
    </TileGrid>
  );
  return (
    <Page
      title="Connections"
      sub={`${ok.length} connected${needs.length ? `, ${needs.length} need${needs.length === 1 ? "s" : ""} you` : ""}. Each system is connected once, and agents get only the tools they're granted.`}
      tools={
        <>
          <Button onClick={onRefresh} disabled={refresh}>
            {refresh ? "Checking…" : "Check again"}
          </Button>
          <LinkButton variant="primary" href="#/settings/connections/add">Add connection</LinkButton>
        </>
      }
    >
      {q.get("saved") && <Banner action={<Button size="sm" onClick={clear}>Dismiss</Button>}>{displayName(q.get("saved")!)} is saved. Agents get its tools on their next job.</Banner>}
      {done && <Banner>{displayName(done)} is connected. You can close this tab.</Banner>}
      {/* A failed sign-in of a connection without a tile here (Google's): its reason, and the way on. */}
      {q.get("error") && !conns.connections.some((r) => r.name === q.get("connect")) && (
        <Banner tone="danger" action={<Button size="sm" onClick={clear}>Dismiss</Button>}>
          {q.get("error")}{redoOf(q) && <RedoLinks redo={redoOf(q)!} />} Nothing changed; press Connect to try again.
        </Banner>
      )}
      <OrganisationPicker compact onApplied={onRefresh} />
      {listed && <ListedSection data={listed} can={can} open={opened} onOpen={(n) => (setOpened(n), q.get("open") && clear())} onChanged={() => { reloadListed(); onRefresh(); }} />}
      {needs.length > 0 && <Section title="Needs you" count={needs.length}>{tiles(needs)}</Section>}
      {idle.length > 0 && <Section title="Not connected yet" count={idle.length} hint="Optional: connect one when you want agents to use it.">{tiles(idle)}</Section>}
      {ok.length > 0 && <Section title="Connected" count={ok.length}>{tiles(ok)}</Section>}
      {built.length > 0 && <Section title="Built in" count={built.length} hint="Part of every agent run; nothing to set up.">{tiles(built)}</Section>}
      <Group title="Warehouse sources" count={conns.sources.length} hint="What each source last brought into the shared warehouse.">
        {conns.sourcesError ? (
          <p className="st-empty">The apps platform didn't answer, so source state is unknown.</p>
        ) : !conns.sources.length ? (
          <p className="st-empty">No warehouse sources yet. They appear when a module that writes to the warehouse is on.</p>
        ) : (
          conns.sources.map((s) => {
            const sv = sourceStatus(s);
            return <Row key={s.name} title={<code>{s.name}</code>} sub={sv.reason} meta={<StatusDot tone={sv.status === "error" ? "failed" : s.failing ? "needs" : "ok"}>{sv.status === "error" ? "Behind" : s.failing ? "Last pass failed" : "Up to date"}</StatusDot>} />;
          })
        )}
      </Group>
    </Page>
  );
}

/** One connection: a tile with its state and its one action (Connect, Reconnect, Set up); everything else in its dialog. */
function ConnectionTile({ r, v, can, shipped, agents, connect: asked, onAsked, onRefresh }: { r: ConnectionRow; v: Verdict; can: Can; shipped?: ListedConnection; agents: AgentChoice[]; connect?: { error: string | null; account?: string | null; clientId?: string | null; redo?: Redo | null }; onAsked: () => void; onRefresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [seeTools, setSeeTools] = useState(false);
  // A module's optional second setup path (a bot, its own app) is the connection's "Advanced" link, not a choice at first connect.
  const flow = useFlows()?.find((f) => f.module === r.module);
  const advanced = flow?.advanced;
  // A connection of the module other than its sign-in (Slack's `slack_live`, the bot) is set up on the advanced page: the basic
  // page would show the sign-in as connected while this row is not.
  const ownAdvanced = Boolean(advanced && flow?.signin && r.name !== flow.signin && !r.signIn);
  const c = { id: r.signIn?.id ?? r.name, label: displayName(r.name), signIn: r.signIn };
  // A module sign-in connects in one click (Connect.tsx); Google's own Connect is a link; one that needs its client made first
  // (a setup flow) says Set up.
  const connect = v.action ? (
    r.signIn ? (
      <ConnectButton c={c} variant={v.status === "connected" || v.status === "error" ? undefined : "primary"} size="sm" word={v.action.label} />
    ) : r.google ? (
      <GoogleButton account={new URL(v.action.href, location.href).searchParams.get("account") ?? undefined} web={r.google.web} accountVia={(a => (a ? r.google?.clients?.[a] : undefined))(new URL(v.action.href, location.href).searchParams.get("account") ?? undefined)} variant={v.status === "signed_out" ? "primary" : undefined} size="sm" word={v.action.label} />
    ) : (
      <LinkButton variant={v.status === "signed_out" ? "primary" : undefined} size="sm" href={v.action.href}>
        {v.action.label}
      </LinkButton>
    )
  ) : v.status === "not_configured" ? (
    <SetupButton module={r.module} primary size="sm" advanced={ownAdvanced} />
  ) : null;
  // A sign-in that holds a token (ok, expired, or not checked yet: unknown) can run again: to grant more (the scope picker),
  // switch accounts, or move to an organisation's app.
  const again = r.signIn?.configured && r.signIn.state !== "missing" && r.signIn.state !== "none" && can.signIn ? <ConnectButton c={c} size="sm" /> : null;
  // Never signed in reads "Not connected yet", calm; "Signed out" is a sign-in that stopped working.
  const status = <StatusDot tone={TONE[v.status]}>{STATUS_LABEL[v.status]}</StatusDot>;
  const who = r.kind === "service" ? "Engineer jobs" : v.status === "builtin" ? null : r.grants.length ? `${r.grants.length} agent${r.grants.length === 1 ? "" : "s"}` : "No agents yet";
  return (
    <>
      <Tile
        onOpen={() => setOpen(true)}
        name={r.name}
        title={displayName(r.name)}
        tone={v.status === "error" ? "failed" : v.status === "signed_out" || v.status === "not_configured" ? "needs" : undefined}
        status={status}
        facts={
          <>
            {who && <span>{who}</span>}
            {linesNeeding(r.signIn) > 0 && <span className="st-need">{linesNeeding(r.signIn)} to fix</span>}
            {r.kind === "connection" && v.status !== "builtin" && <span>{r.tools.read} read, {r.tools.write} write tools</span>}
          </>
        }
        foot={r.module || "core"}
        action={connect ?? again ?? undefined}
      >
        {v.reason}
      </Tile>
      {asked && (r.google ? <GoogleConnect account={asked.account} error={asked.error} redo={asked.redo} web={r.google.web} accountVia={asked.account ? r.google.clients?.[asked.account] : undefined} onClose={onAsked} /> : <ConnectDialog c={{ ...c, params: { ...(asked.account ? { account: asked.account } : {}), ...(asked.clientId ? { client_id: asked.clientId } : {}) } }} error={asked.error} onClose={onAsked} />)}
      {seeTools && shipped && <ListedDialog c={shipped} agents={agents} signIn={undefined} can={can} onClose={() => setSeeTools(false)} onChanged={onRefresh} />}
      {/* A sign-in that lists its accounts acts on each one in its row: no footer action that leaves the account unsaid. */}
      <Dialog open={open} onClose={() => setOpen(false)} title={displayName(r.name)} wide actions={r.signIn?.accounts?.length ? undefined : connect ?? again}>
        <div className="st-conn">
          <p className="st-conn-state">
            {status} <span>{v.reason}</span>
          </p>
          {v.hint && <p className="st-hint">{v.hint}</p>}
          <SignInLines c={c} can={can.signIn} />
          {r.signIn?.state === "ok" && <TestSignIn id={r.signIn.id ?? r.name} />}
          {r.signIn && <SignInAccounts c={c} s={r.signIn} can={can.signIn} onChanged={onRefresh} />}
          {r.signIn?.state === "ok" && r.signIn.disconnect && can.signIn && <DisconnectSignIn id={r.signIn.id ?? r.name} label={displayName(r.name)} />}
          {r.google?.accounts.some((a) => a.state === "ok") && <TestSignIn id={r.name} google />}
          {!connect && r.setup && v.status === "not_configured" && <p className="st-hint">{r.setup}</p>}
          <Facts r={r} />
          {shipped && <div><Button size="sm" onClick={() => setSeeTools(true)}>See its tools</Button></div>}
          {r.google && <GoogleAccounts g={r.google} />}
          {flow && (
            <p className="st-hint">
              {/* Both of a module's setup pages, reachable from its own row: the sign-in page and, when it has one, the advanced one. */}
              <a href={`#/setup/${r.module}`}>{flow.title} setup</a>
              {advanced && (
                <>
                  {" · "}
                  <a href={`#/setup/${r.module}?path=advanced`}>Advanced: {advanced.title}</a>
                </>
              )}
            </p>
          )}
        </div>
      </Dialog>
    </>
  );
}

/** Disconnect: revokes the sign-in at the vendor (a service that serves /auth/disconnect), after a confirm; reconnecting needs a new sign-in. */
function DisconnectSignIn({ id, label }: { id: string; label: string }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const confirm = () => {
    setBusy(true);
    setProblem("");
    api.disconnect(id).then(() => setAsking(false), (e: Error) => setProblem(e.message)).finally(() => setBusy(false));
  };
  return (
    <div className="st-test">
      <Button size="sm" variant="quiet" onClick={() => setAsking(true)}>Disconnect</Button>
      <Dialog
        open={asking}
        onClose={() => setAsking(false)}
        title={`Disconnect ${label}`}
        actions={
          <>
            <Button onClick={() => setAsking(false)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={confirm}>{busy ? "Disconnecting…" : "Disconnect"}</Button>
          </>
        }
      >
        {problem && <Banner tone="danger">{problem}</Banner>}
        <p>Disconnect {label}? This signs AidenHQ out at {label}; reconnecting needs a new sign-in.</p>
      </Dialog>
    </div>
  );
}

/** Test connection: one live read through the sign-in; what is wrong comes back in words with the one thing to do. */
function TestSignIn({ id, google }: { id: string; google?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const test = () => {
    setBusy(true);
    setResult(null);
    (google ? api.testGoogle() : api.testSignIn(id)).then(setResult, (e: Error) => setResult({ ok: false, message: e.message })).finally(() => setBusy(false));
  };
  return (
    <div className="st-test">
      <Button size="sm" disabled={busy} onClick={test}>
        {busy ? "Testing…" : "Test"}
      </Button>
      {result && (result.ok ? <Banner>It works: {result.detail || `${displayName(id)} answered.`}</Banner> : <Banner tone="danger">{result.message}{result.fix ? ` ${result.fix}.` : ""}{result.redo && <RedoLinks redo={result.redo} />}</Banner>)}
    </div>
  );
}

function Facts({ r }: { r: ConnectionRow }) {
  const writers = r.grants.filter((g) => g.access === "write");
  const readers = r.grants.filter((g) => g.access === "read");
  return (
    <dl className="st-facts">
      {r.kind === "service" ? (
        <>
          <dt>Used by</dt>
          <dd>The runner's Engineer jobs</dd>
        </>
      ) : (
        <>
          {writers.length > 0 && (
            <>
              <dt>Read and write</dt>
              <dd>{writers.map((g) => g.name).join(", ")}</dd>
            </>
          )}
          {readers.length > 0 && (
            <>
              <dt>Read only</dt>
              <dd>{readers.length > 8 ? `${readers.slice(0, 8).map((g) => g.name).join(", ")} and ${readers.length - 8} more` : readers.map((g) => g.name).join(", ")}</dd>
            </>
          )}
          {!r.grants.length && (
            <>
              <dt>Granted to</dt>
              <dd className="muted">No agent yet</dd>
            </>
          )}
          <dt>Tools</dt>
          <dd>
            {r.tools.read} read, {r.tools.write} write{r.transport !== "built in" ? `, over ${r.transport}` : ""}
          </dd>
        </>
      )}
      {r.probe && (
        <>
          <dt>Health</dt>
          <dd>
            Checked {when(r.probe.checkedAt)}, last answered {when(r.probe.lastOkAt)}
          </dd>
        </>
      )}
      <dt>Module</dt>
      <dd>
        <code>{r.module || "core"}</code>
        {r.name !== r.module && <code className="muted"> {r.name}</code>}
      </dd>
    </dl>
  );
}

function MakePrimary({ account }: { account: string }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  return (
    <>
      <Button size="sm" variant="quiet" disabled={busy} onClick={() => { setBusy(true); setProblem(""); api.googlePrimary(account).catch((e: Error) => setProblem(e.message)).finally(() => setBusy(false)); }}>Make primary</Button>
      {problem && <span className="muted" role="alert">{problem}</span>}
    </>
  );
}

function GoogleAccounts({ g }: { g: NonNullable<ConnectionRow["google"]> }) {
  return (
    <ul className="st-accounts">
      {g.accounts.map((a) => (
        <li key={a.email}>
          <StatusDot tone={a.state === "ok" ? "ok" : a.state === "unknown" ? "idle" : "needs"}>{a.state === "ok" ? "Working" : a.state === "expired" ? "Stopped working" : a.state === "unknown" ? "Checking" : "Error"}</StatusDot>
          <span className="st-account">
            {a.email}
            {a.primary && <span className="muted"> (calendar and meeting notes)</span>}
          </span>
          {!a.primary && <MakePrimary account={a.email} />}
          <GoogleButton account={a.email} web={g.web} accountVia={g.clients?.[a.email]} word="Reconnect" variant="quiet" size="sm" />
        </li>
      ))}
      {g.accounts.length > 1 && <li className="muted">The primary account is the one Calendar and meeting notes use, and the one writes use when they name no account.</li>}
      <li>
        <GoogleButton web={g.web} word="Add a Google account" variant="quiet" size="sm" />
      </li>
    </ul>
  );
}

export function RowsSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <section className="st-group" aria-busy="true" aria-label="Loading">
      <div className="st-rows">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="st-row st-row-sk">
            <span className="sk" style={{ width: `${28 + ((i * 17) % 30)}%`, height: 12 }} />
            <span className="sk" style={{ width: `${44 + ((i * 11) % 30)}%`, height: 10 }} />
          </div>
        ))}
      </div>
    </section>
  );
}
