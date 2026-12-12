// The Connections door (#/connections): outside systems only, grouped by what needs the owner. A tile that stopped working
// shows the reconnect state itself (there is no banner on this door) and holds the screen's one primary action. A tile
// opens its detail: health, accounts, Test, Disconnect and the "Ingest everything" switch.
import { useEffect, useState } from "react";
import { hashQuery, pathOf, replaceHash, useHash } from "./route";
import { AddConnection } from "./AddConnection";
import { ConnectButton } from "./Connect";
import { HttpStatusError } from "./kernel";
import { connectionsApi, type ConnectionTile } from "./kernel-connections";
import { displayName, groupTiles, tileLine, tonesFor, canSignIn } from "./connection-groups";
import type { AddedTile } from "./kernel-added";
import { ConnectionTools } from "./ConnectionTools";
import { ListedPanel } from "./ListedConnections";
import { OrganisationPicker } from "./Organisation";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { SourcesSection } from "./SourcesSection";
import { Suggestions } from "./Suggestions";
import { Banner, Button, Dialog, Disclosure, EmptyState, Facts, Field, FieldRow, Input, LinkButton, PageHeader, Section, StatusDot, Switch, Tag, Tile, TileGrid } from "./ui";
import { when, errText } from "./util";
import "./connections.css";

const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : errText(e));

/** The tile's one action: the kernel's own (Connect, Reconnect, Change access, Set up); none leaves the tile without a footer.
 *  A second way out the kernel names (Reconnect beside "Fix app settings") follows it, never as the primary. */
export function actionOf(t: ConnectionTile, primary?: boolean) {
  const one = (a: NonNullable<ConnectionTile["view"]["action"]>, main: boolean) => {
    if (a.kind === "setup" || a.kind === "link") return <a className={`btn sm${main ? " primary" : ""}`} href={a.href ?? `#/connections/setup/${t.module}`}>{a.label}</a>;
    return canSignIn(t) ? <ConnectButton c={{ id: t.name, label: t.title, module: t.module, signin: t.signin }} word={a.label} size="sm" variant={main ? "primary" : undefined} /> : undefined;
  };
  const a = t.view.action;
  if (!a) return undefined;
  const second = t.view.secondary && one(t.view.secondary, false);
  return second ? <span className="conn-fail-acts">{one(a, primary === true)}{second}</span> : one(a, primary === true);
}

/** A tile's facts: who uses it, what needs fixing in its sign-in lines, and a problem's detail. */
function factsOf(t: ConnectionTile) {
  const fix = (t.lines ?? []).filter((l) => l.state !== "ok").length;
  const who = t.kind === "service" ? "Engineer jobs" : t.view.label === "Built in" ? null : t.usedBy.length ? `${t.usedBy.length} agent${t.usedBy.length === 1 ? "" : "s"}` : "No agents yet";
  const problem = t.view.state === "problem" && t.view.why ? <Disclosure summary="Details">{t.view.why}</Disclosure> : null;
  const tools = t.kind === "connection" && t.view.label !== "Built in" && t.tools.read + t.tools.write > 0 ? `${t.tools.read} read, ${t.tools.write} write tools` : null;
  if (!who && !fix && !problem && !tools) return undefined;
  return (
    <>
      {who && <span>{who}</span>}
      {fix > 0 && <span> · {fix} to fix</span>}
      {tools && <span>{who ? " · " : ""}{tools}</span>}
      {problem}
    </>
  );
}

/** A sign-in the vendor's tab could not finish (the kernel's callback returns here with `error=`): the reason, and where to redo it. */
function SignInFailed({ why, t, onDismiss }: { why: string; t?: ConnectionTile; onDismiss: () => void }) {
  // Whether the connection's module has a guide to go back to (a sign-in tile carries no `setup` of its own).
  const [guide, setGuide] = useState(false);
  useEffect(() => {
    if (!t) return;
    let live = true;
    connectionsApi.flows(t.module).then((r) => live && setGuide(r.flows.length > 0), () => {});
    return () => void (live = false);
  }, [t?.module]);
  return (
    <Banner
      tone="danger"
      action={<span className="conn-fail-acts">{guide && t && <a className="btn sm" href={`#/connections/setup/${t.module}`}>Review its setup steps</a>}<Button size="sm" variant="quiet" onClick={onDismiss}>Dismiss</Button></span>}
    >
      The sign-in didn't finish: {why.replace(/[.\s]*$/, ".")}{t ? " Try again below." : ""}
    </Banner>
  );
}

export function ConnectionsView({ add }: { add?: boolean }) {
  const q = useQuery(QUERIES.connections);
  // A connect/authorize link (a source's `needs_authorization` state, Aiden's connect tool) opens that connection's dialog,
  // including when the owner follows a second one while this page is already open (the route's `connect` changes).
  const hash = useHash("connections");
  const params = hashQuery(hash);
  const wanted = params.get("connect");
  const [open, setOpen] = useState<string | null>(wanted);
  useEffect(() => {
    if (wanted) setOpen(wanted);
  }, [wanted]);
  // A setup page opened from here (Connect with no app of its own yet) sits over this door: its detail dialog must not stay in front of it.
  useEffect(() => void (pathOf(hash).startsWith("connections/setup/") && setOpen(null)), [hash]);
  const [org, setOrg] = useState(false);
  // A sign-in that failed at the vendor's tab comes back as `?error=<why>` (with `connect=<id>` when the kernel knew which): said once, until dismissed.
  const [failed, setFailed] = useState(() => {
    const why = params.get("error");
    return why ? { why, connection: params.get("connect") } : null;
  });
  const dismissFailed = () => (setFailed(null), replaceHash(hash.split("?")[0] ?? "#/connections"));
  // The tab the board opened for a sign-in comes back as `?connected=<id>`: it closes itself (the one that pressed Connect has turned
  // Connected by now) and, where the browser keeps it open, says so. A connection the owner just added says its tools arrive next job.
  const done = params.get("connected");
  useEffect(() => {
    if (done) window.close();
  }, [done]);
  const [saved, setSaved] = useState<string | null>(null);
  const d = q.data;
  const all = d ? [...d.tiles, ...d.added] : [];
  const g = groupTiles(all);
  // A connection not connected yet, one line each: its name opens it, its reason, its one action.
  const compact = (tiles: ConnectionTile[]) => (
    <ul className="conn-compact">
      {tiles.map((t) => (
        <li key={t.name}>
          <button type="button" className="conn-name" onClick={() => setOpen(t.name)}>{t.title}</button>
          <span className="conn-why">{t.setup?.skipped ? "Skipped for now: set it up whenever you like." : (t.view.why ?? "")}</span>
          {actionOf(t)}
        </li>
      ))}
    </ul>
  );
  const added = new Set(d?.added.map((t) => t.name));
  // A healthy connection needs nothing; one that stopped working offers its fix, else a fresh check.
  const check = (t: ConnectionTile, primary?: boolean) => <Button size="sm" variant={primary ? "primary" : undefined} onClick={(e) => (e.stopPropagation(), void connectionsApi.test(t.name).finally(() => void q.reload()))}>Check again</Button>;
  // An added connection that is signed in but lists no tools yet: its tools are the next step.
  const addTools = (t: ConnectionTile) => (added.has(t.name) && t.view.state === "connected" && d?.added.find((x) => x.name === t.name)?.def.tools.length === 0 ? <Button size="sm" onClick={(e) => (e.stopPropagation(), setOpen(t.name))}>Add its tools</Button> : undefined);
  const tileAction = (t: ConnectionTile, primary?: boolean) => (t.view.state === "connected" ? addTools(t) : actionOf(t, primary) ?? (t.view.state === "problem" || t.view.state === "retrying" ? check(t, primary && t.view.state === "problem") : undefined));
  const tileOf = (t: ConnectionTile, primary?: boolean) => {
    // A need a connected connection raised (the GitHub App, a repository outside the list) shows on the tile itself; its hint is
    // the tile's action. One that stopped working keeps its own explanation and action: a line left from when it worked must not
    // hide why the owner is needed now.
    const need = t.view.state === "connected" ? (t.lines ?? []).find((l) => l.state !== "ok") : undefined;
    return (
      <Tile
        key={t.name}
        name={t.title}
        title={t.title}
        onOpen={() => setOpen(t.name)}
        tone={t.view.state === "problem" ? "failed" : t.view.state === "needs_reconnect" || t.view.state === "needs_setup" ? "needs" : undefined}
        status={t.view.state === "connected" ? undefined : <StatusDot tone={tonesFor(t.view.state)}>{t.view.label}</StatusDot>}
        foot={added.has(t.name) ? <Tag>Added by you</Tag> : undefined}
        action={tileAction(t, primary) ?? (need?.hint ? <a className="btn sm" href={need.hint}>{need.label}</a> : undefined)}
        facts={factsOf(t)}
      >
        {need ? need.value : tileLine(t)}
      </Tile>
    );
  };
  // An old link names a module (#/connect/<module>): its first tile opens.
  const sel = all.find((t) => t.name === open) ?? all.find((t) => t.module === open);
  // The page's one primary action is the thing that matters most: a model for Aiden, else a connection that stopped working; with neither,
  // adding a connection. Optional ones that were never set up are quiet rows.
  const activeModel = d?.model.providers.find((p) => p.id === d.model.active);
  // A selected provider this install does not offer (Claude without its box) cannot take a call either.
  const modelOff = !!d && d.model.providers.length > 0 && activeModel?.view.state !== "connected";
  const fixFirst = !modelOff && g.needs.length > 0;
  return (
    <main className="ui-page conn-page">
      <PageHeader title="Connections" sub="The outside systems your team reads and writes: sign in once, and the agents you allow can use it." actions={add ? undefined : <><Button variant="quiet" onClick={() => void q.reload()}>Check again</Button><a className={`btn${d && !modelOff && !fixFirst ? " primary" : ""}`} href="#/connections/add">Add connection</a></>} />
      {failed && failed.connection !== sel?.name && <SignInFailed why={failed.why} onDismiss={dismissFailed} />}
      {add ? (
        <AddConnection prefill={params} onDone={(name, signIn) => void q.reload().then(() => (location.hash = "#/connections", setOpen(name), setSaved(signIn ? null : name)))} onCancel={() => (location.hash = "#/connections")} />
      ) : !d ? (
        q.error ? (
          <EmptyState action={<Button onClick={() => void q.reload()}>Try again</Button>}><strong>Couldn't load your connections.</strong> {q.error}</EmptyState>
        ) : (
          <SkeletonLines lines={4} />
        )
      ) : (
        <>
          {done && <Banner>{displayName(done)} is connected. You can close this tab.</Banner>}
          {saved && <Banner action={<Button size="sm" onClick={() => setSaved(null)}>Dismiss</Button>}>{displayName(saved)} is saved. Agents get its tools on their next job.</Banner>}
          {modelOff && <Banner tone="warn" action={<LinkButton variant="primary" href="#/settings/model">Connect a model</LinkButton>}>Aiden needs a model to think with. Connect one first; the rest can wait.</Banner>}
          {g.needs.length > 0 && (
            <Section title="Needs you" count={g.needs.length}>
              <TileGrid>{g.needs.map((t, i) => tileOf(t, fixFirst && i === 0))}</TileGrid>
            </Section>
          )}
          {g.connected.length > 0 && (
            <Section title="Connected" count={g.connected.length}>
              <TileGrid>{g.connected.map((t) => tileOf(t))}</TileGrid>
            </Section>
          )}
          <Suggestions />
          {g.notConnected.length > 0 && (
            <Section title="Not connected yet" count={g.notConnected.length}>
              {compact(g.notConnected)}
            </Section>
          )}
          {g.extras.length > 0 && (
            <Disclosure summary={`Optional extras (${g.extras.length})`}>
              {compact(g.extras)}
            </Disclosure>
          )}
          <SourcesSection />
          {all.length === 0 && <EmptyState><strong>No connections yet.</strong> Modules that talk to an outside system list it here.</EmptyState>}
          {g.builtIn.length > 0 && (
            <Disclosure summary={`Built in (${g.builtIn.length})`}>
              <TileGrid>{g.builtIn.map((t) => tileOf(t))}</TileGrid>
            </Disclosure>
          )}
        </>
      )}
      {d && !add && d.organisations.length > 0 && (
        <p className="setup-hint conn-org">
          {d.organisations.find((o) => o.id === d.organisation.chosen) ? `Signing in with ${d.organisations.find((o) => o.id === d.organisation.chosen)?.name}'s apps` : "Your organisation can supply the sign-in apps"} · <button type="button" className="conn-name" onClick={() => setOrg(true)}>{d.organisation.chosen ? "Change organisation" : "Choose organisation"}</button>
        </p>
      )}
      {d && (
        <Dialog open={org} onClose={() => setOrg(false)} title="Your organisation" actions={<Button onClick={() => setOrg(false)}>Close</Button>}>
          <OrganisationPicker choices={d.organisations} chosen={d.organisation.chosen} suggested={d.organisation.suggested} onApplied={() => { setOrg(false); void q.reload(); }} compact />
        </Dialog>
      )}
      {sel && <Detail t={sel} failure={failed && failed.connection === sel.name ? <SignInFailed why={failed.why} t={sel} onDismiss={dismissFailed} /> : undefined} addedTile={d?.added.find((x) => x.name === sel.name)} onClose={() => setOpen(null)} reload={q.reload} />}
    </main>
  );
}

function Detail({ t, failure, addedTile, onClose, reload }: { t: ConnectionTile; failure?: React.ReactNode; addedTile: AddedTile | undefined; onClose: () => void; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [confirmAccount, setConfirmAccount] = useState<string | null>(null);
  // Disconnecting the connection disconnects every account it holds; one account's row disconnects only that one.
  const disconnectAll = async () => {
    for (const a of t.accounts?.length ? t.accounts.map((x) => x.id) : [undefined]) await connectionsApi.disconnect(t.name, a);
  };
  const act = async (f: () => Promise<unknown>, ok?: () => string) => {
    setBusy(true);
    setError("");
    try {
      await f();
      if (ok) setResult(ok());
      await reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const [newAccount, setNewAccount] = useState("");
  // A module's setup: its own page again, and any other way it declares (an advanced one), reachable once it is done.
  const [ways, setWays] = useState<{ id: string; label: string }[]>([]);
  // A signed-in connection's module may have setup ways too (GitHub's App): they are listed the same way.
  useEffect(() => {
    if (!t.module) return;
    let live = true;
    connectionsApi.flows(t.module).then((r) => live && setWays(r.flows.map((f) => ({ id: f.id, label: f.label }))), () => {});
    return () => void (live = false);
  }, [t.module]);
  const connectedAny = t.view.state === "connected" || t.view.state === "retrying" || t.view.state === "needs_reconnect" || t.view.state === "problem";
  return (
    <Dialog open onClose={onClose} title={t.title} wide actions={<Button onClick={onClose}>Close</Button>}>
      <div className="conn-detail">
        {failure}
        <p className="conn-state"><StatusDot tone={tonesFor(t.view.state)}>{t.view.label}</StatusDot> {t.view.state === "problem" ? "Not working right now." : t.view.state === "retrying" ? "AidenHQ retries it by itself; no need to reconnect." : (t.view.why ?? "")}</p>
        {(t.view.state === "problem" || t.view.state === "retrying") && t.view.why && <Disclosure summary="Details"><p className="conn-why">{t.view.why}</p></Disclosure>}
        {error && <Banner tone="danger">{error}</Banner>}
        {result && <p className="setup-ok-line" role="status">{result}</p>}
        <div className="conn-actions">
          {actionOf(t, t.view.state !== "connected")}
          {t.pairing?.paired && <a className="btn" href={`#/connections/setup/${t.module}?pair=${t.pairing.connection}`}>Pair again</a>}
          {canSignIn(t) && <Button disabled={busy} onClick={() => void act(() => connectionsApi.test(t.name).then((r) => setResult(r.problem ? `Not working: ${r.problem}` : r.status === "connected" ? "Working." : `Checked: ${r.status ?? r.state}`)))}>Test</Button>}
          {canSignIn(t) && connectedAny && (confirm ? (
            <>
              <Button variant="danger" disabled={busy} onClick={() => void act(disconnectAll, () => "Disconnected.")}>Disconnect {t.title}</Button>
              <Button variant="quiet" onClick={() => setConfirm(false)}>Keep it</Button>
            </>
          ) : (
            <Button variant="quiet" onClick={() => setConfirm(true)}>Disconnect</Button>
          ))}
        </div>
        {t.lines && t.lines.length > 0 && (
          <ul className="conn-lines">
            {t.lines.map((l) => (
              <li key={l.label} title={l.hint}>
                <StatusDot tone={l.state === "ok" ? "ok" : l.state === "warn" ? "needs" : "failed"}>{l.label}</StatusDot>
                <span>{l.hint?.startsWith("https://") ? <a href={l.hint} target="_blank" rel="noreferrer">{l.value}</a> : l.hint?.startsWith("#/") ? <a href={l.hint}>{l.value}</a> : l.value}{l.time ? ` · ${when(l.time)}` : ""}</span>
                {l.key && <Button size="sm" variant="quiet" disabled={busy} title="Hide this suggestion for good" onClick={() => void act(() => connectionsApi.dismiss(t.name, l.key!))}>Dismiss</Button>}
              </li>
            ))}
          </ul>
        )}
        {t.accounts && t.accounts.length > 0 && (
          <Section title="Accounts">
            <ul className="conn-lines">
              {t.accounts.map((a) => (
                <li key={a.id}>
                  <StatusDot tone={a.state === "ok" ? "ok" : a.state === "expired" ? "needs" : "idle"}>{a.label}</StatusDot>
                  <span>{a.detail ?? ""}{a.primary ? " · main account" : ""}</span>
                  {a.state !== "ok" && canSignIn(t) && <ConnectButton c={{ id: t.name, label: t.title, signin: t.signin, account: a.id }} word="Reconnect" size="sm" />}
                  {a.state === "ok" && !a.primary && canSignIn(t) && t.accounts!.length > 1 && <Button size="sm" variant="quiet" disabled={busy} onClick={() => void act(() => connectionsApi.primary(t.name, a.id), () => `${a.label} is now the main account.`)}>Make main</Button>}
                  {a.state === "ok" && canSignIn(t) && !t.signin?.readOnly && (t.signin?.groups.length ?? 0) > 0 && t.accounts!.length > 1 && <ConnectButton c={{ id: t.name, label: t.title, signin: t.signin, account: a.id }} word="Change access" size="sm" />}
                  {canSignIn(t) && t.accounts!.length > 1 && (confirmAccount === a.id ? (
                    <>
                      <Button size="sm" variant="danger" disabled={busy} onClick={() => void act(() => connectionsApi.disconnect(t.name, a.id), () => `Disconnected ${a.label}.`).then(() => setConfirmAccount(null))}>Disconnect {a.label}</Button>
                      <Button size="sm" variant="quiet" onClick={() => setConfirmAccount(null)}>Keep it</Button>
                    </>
                  ) : (
                    <Button size="sm" variant="quiet" onClick={() => setConfirmAccount(a.id)}>Disconnect</Button>
                  ))}
                </li>
              ))}
            </ul>
          </Section>
        )}
        {t.signin?.many && canSignIn(t) && (
          <div className="conn-add-account">
            <Field label="Add another account" help="A short name for it: starts with a letter or digit, then letters, digits, dots, dashes (work, personal).">
              {(id, d) => <Input id={id} aria-describedby={d} value={newAccount} onChange={(e) => setNewAccount(e.target.value.trim())} placeholder="work" autoComplete="off" />}
            </Field>
            {/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(newAccount) && newAccount !== "default" && !t.accounts?.some((a) => a.id === newAccount) ? (
              <ConnectButton c={{ id: t.name, label: t.title, signin: t.signin, account: newAccount, adding: true }} word={`Add ${newAccount}`} onClose={() => (setNewAccount(""), void reload())} />
            ) : (
              <Button disabled>Add account</Button>
            )}
          </div>
        )}
        <FieldRow title="Ingest everything" help={`Agents always read ${t.title} live through its tools. Turn this on to also keep a full copy in your warehouse; a feature that needs the copy turns it on itself and says so.`}>
          <Switch on={t.bulkIngest} label="Ingest everything" onChange={(on) => void act(() => connectionsApi.ingest(t.name, on))} disabled={busy} />
        </FieldRow>
        {!addedTile && t.tools.read + t.tools.write > 0 && <ConnectionTools connection={t.name} title={t.title} />}
        {addedTile && <ListedPanel tile={addedTile} primary={t.view.state === "connected"} reload={reload} onRemoved={onClose} />}
        <Facts items={[["Connected", t.connectedAt ? when(t.connectedAt) : null], ["Last worked", t.lastOkAt ? when(t.lastOkAt) : null], ["Account", t.account]]} />
        {ways.length > 0 && (
          <p className="setup-hint">
            <a href={`#/connections/setup/${t.module}?flow=${encodeURIComponent(ways[0]!.id)}`}>{ways[0]!.label} setup</a>
            {ways.slice(1).map((w) => (
              <span key={w.id}>{" · "}<a href={`#/connections/setup/${t.module}?flow=${encodeURIComponent(w.id)}`}>Advanced: {w.label}</a></span>
            ))}
          </p>
        )}
        {t.module && (
          <Disclosure summary="Details">
            <Facts items={[["Module", t.module], ["Name", t.name]]} />
          </Disclosure>
        )}
      </div>
    </Dialog>
  );
}
