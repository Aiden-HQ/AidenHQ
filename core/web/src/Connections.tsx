// The Connections door (#/connections): outside systems only. What needs the owner comes first with its fix (one primary
// action on the screen), then what is connected, then services to add. A row opens its connection's details: health,
// accounts, its saved copy, its tools, Test, Disconnect. Adding one is two steps (#/connections/add).
import { useEffect, useState } from "react";
import { hashQuery, pathOf, replaceHash, useHash } from "./route";
import { AddConnection } from "./AddConnection";
import { ConfirmConnection } from "./ConfirmConnection";
import type { Started } from "./add-connection";
import { ConnectButton, type Launch } from "./Connect";
import { HttpStatusError } from "./kernel";
import { connectionsApi, type ConnectionTile } from "./kernel-connections";
import { displayName, groupTiles, tileLine, tonesFor, canSignIn } from "./connection-groups";
import type { AddedTile } from "./kernel-added";
import { ConnectionTools } from "./ConnectionTools";
import { SERVICES, serviceFor } from "./gallery";
import type { ModulesList } from "./kernel-modules";
import { titleOf } from "./shared/library-title";
import { ListedPanel } from "./ListedConnections";
import { OrganisationPicker } from "./Organisation";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { ServiceGallery, type Offered } from "./ServiceGallery";
import { ServiceRow } from "./ServiceRow";
import { SkeletonLines } from "./Skeleton";
import { resyncWord, SourceList, troubleOf, useSources, type Sources } from "./SourcesSection";
import { Suggestions } from "./Suggestions";
import { Banner, Button, Dialog, Disclosure, EmptyState, Facts, Field, FieldRow, Input, LinkButton, PageHeader, Section, StatusDot, Switch } from "./ui";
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

/** Who holds a connection's tools, in words: "Used by Max and Sam". */
/** What "Add a service" offers beside the listed services: packages that only bring a connection and aren't on. */
function offeredOf(d: ModulesList | undefined): Offered[] {
  const listed = new Set(SERVICES.flatMap((s) => ("module" in s ? [s.module] : [])));
  const off = (d?.modules ?? []).filter((m) => !m.on && m.brings === "connections" && !listed.has(m.name));
  const sources = (d?.library ?? []).filter((l) => l.consent.brings === "connections");
  return [
    ...off.map((m): Offered => ({ key: m.name, name: m.title, about: m.description, href: `#/agents/modules/${m.name}`, action: "Set up" })),
    ...sources.map((l): Offered => ({ key: `${l.name}@${l.marketplace}`, name: l.title || titleOf(l.name), about: l.description, href: `#/agents/add?entry=${encodeURIComponent(`${l.name}@${l.marketplace}`)}`, action: "Add" })),
  ];
}
function usedBy(t: ConnectionTile) {
  if (t.kind === "service") return "Used by Engineer tasks";
  const names = t.usedBy.map((u) => u.agent.name);
  if (!names.length) return "No agents use it yet";
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
  return `Used by ${shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0]}`;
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
  const mods = useQuery(QUERIES.modules).data;
  const sources = useSources();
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
  // The sign-in step 1 (or a gallery Connect) opened, shown by step 2.
  const [signingIn, setSigningIn] = useState<{ name: string; launch: Launch } | null>(null);
  const d = q.data;
  const all = d ? [...d.tiles, ...d.added] : [];
  const addedByName = new Map(d?.added.map((t) => [t.name, t]));
  const rowsOf = (t: ConnectionTile) => sources.rows.filter((r) => r.connection === t.name);
  // Added, saved and never confirmed: step 2 is still to do.
  const unfinished = (t: ConnectionTile) => addedByName.get(t.name)?.def.tools.length === 0;
  const trouble = (t: ConnectionTile) => (t.view.state === "connected" || t.view.state === "retrying" ? troubleOf(rowsOf(t)) : undefined);
  const grouped = groupTiles(all.filter((t) => !unfinished(t)));
  const g = {
    ...grouped,
    needs: [...grouped.needs, ...grouped.connected.filter(trouble), ...all.filter(unfinished)],
    connected: grouped.connected.filter((t) => !trouble(t)),
  };
  const confirmHref = (name: string) => `#/connections/add?saved=${encodeURIComponent(name)}`;
  // Its name (or an old `?connect=` link) opens an unfinished one at the step it is on.
  const openOne = (name: string) => {
    const t = all.find((x) => x.name === name);
    if (t && unfinished(t)) location.hash = confirmHref(name);
    else setOpen(name);
  };
  // An old link names a module (#/connect/<module>): its first tile opens.
  const sel = all.find((t) => t.name === open) ?? all.find((t) => t.module === open);
  useEffect(() => {
    if (!add && sel && unfinished(sel)) {
      setOpen(null);
      location.hash = confirmHref(sel.name);
    }
  }, [add, sel?.name, d]);
  const started = (s: Started) =>
    void q.reload().then(() => {
      setSigningIn(s.launch ? { name: s.name, launch: s.launch } : null);
      location.hash = confirmHref(s.name);
    });
  const finished = (name: string) => void q.reload().then(() => ((location.hash = "#/connections"), setSaved(name)));
  const toList = () => (location.hash = "#/connections");

  // A healthy connection needs nothing; one that stopped working offers its fix, else a fresh check.
  const check = (t: ConnectionTile, primary?: boolean) => <Button size="sm" variant={primary ? "primary" : undefined} onClick={() => void connectionsApi.test(t.name).finally(() => void q.reload())}>Check again</Button>;
  // A need a connected connection raised (the GitHub App, a repository outside the list) shows on its row; its hint is the action.
  const needOf = (t: ConnectionTile) => (t.view.state === "connected" ? (t.lines ?? []).find((l) => l.state !== "ok") : undefined);
  // One press for what broke. A retired scope is left to its own button in the details: resyncing it turns the saved copy
  // back on, which the owner may have turned off.
  const resyncButton = (t: ConnectionTile, primary?: boolean) => {
    const rows = rowsOf(t).filter((r) => r.resync && r.state !== "retired");
    return rows.length ? <Button size="sm" variant={primary ? "primary" : undefined} disabled={sources.busy !== null} onClick={() => void sources.resync(rows)}>{sources.busy !== null ? "Resyncing…" : resyncWord(rows)}</Button> : undefined;
  };
  const needAction = (t: ConnectionTile, primary: boolean) => {
    if (unfinished(t)) return <a className={`btn sm${primary ? " primary" : ""}`} href={confirmHref(t.name)}>Finish setting up</a>;
    if (trouble(t)) return resyncButton(t, primary) ?? <Button size="sm" variant={primary ? "primary" : undefined} onClick={() => openOne(t.name)}>See what failed</Button>;
    return actionOf(t, primary) ?? (t.view.state === "problem" || t.view.state === "retrying" ? check(t, primary && t.view.state === "problem") : undefined);
  };
  const logoOf = (t: ConnectionTile) => serviceFor(t.module, addedByName.get(t.name)?.def.url)?.logo;
  const activeModel = d?.model.providers.find((p) => p.id === d.model.active);
  // A selected provider this install does not offer (Claude without its box) cannot take a call either.
  const modelOff = !!d && d.model.providers.length > 0 && activeModel?.view.state !== "connected";
  // The page's one primary action is the thing that matters most: a model for Aiden, else the first thing that needs the owner.
  const fixFirst = !modelOff && g.needs.length > 0;
  // A source with no row on this page (the server's own) is listed only when it needs a look.
  const names = new Set(all.map((t) => t.name));
  const loose = d ? sources.rows.filter((r) => (!r.connection || !names.has(r.connection)) && (r.resync || troubleOf([r]))) : [];

  if (add) {
    const name = params.get("saved") ?? params.get("edit");
    const tile = name ? addedByName.get(name) : undefined;
    if (name && !tile) {
      return (
        <main className="ui-page conn-page">
          {!d ? <SkeletonLines lines={4} /> : <EmptyState action={<LinkButton href="#/connections">Back to Connections</LinkButton>}><strong>There's no connection to finish here.</strong> It may have been removed.</EmptyState>}
        </main>
      );
    }
    return params.get("saved") && tile ? (
      <ConfirmConnection
        key={tile.name}
        tile={tile}
        launch={signingIn?.name === tile.name ? signingIn.launch : undefined}
        onLaunchDone={() => (setSigningIn(null), void q.reload())}
        onStale={() => void q.reload()}
        failure={failed && failed.connection === tile.name ? <SignInFailed why={failed.why} t={tile} onDismiss={dismissFailed} /> : undefined}
        onDone={() => finished(tile.name)}
        onChange={() => (location.hash = `#/connections/add?edit=${encodeURIComponent(tile.name)}`)}
        onRemoved={() => void q.reload().then(toList)}
        onLater={toList}
      />
    ) : (
      <AddConnection key={tile?.name ?? ""} prefill={params} editing={tile} onSaved={started} onCancel={toList} />
    );
  }

  return (
    <main className="ui-page conn-page">
      <PageHeader title="Connections" sub="The apps your team can read and act in. Connect each one once." actions={<><Button variant="quiet" onClick={() => void q.reload()}>Check again</Button><a className="btn" href="#/connections/add">Add a custom connection</a></>} />
      {failed && failed.connection !== sel?.name && <SignInFailed why={failed.why} onDismiss={dismissFailed} />}
      {!d ? (
        q.error ? (
          <EmptyState action={<Button variant="primary" onClick={() => void q.reload()}>Try again</Button>}><strong>Couldn't load connections.</strong> The board didn't answer. Your team keeps working.</EmptyState>
        ) : (
          <div role="status" aria-label="Loading connections"><SkeletonLines lines={6} /></div>
        )
      ) : (
        <>
          {done && <Banner>{displayName(done)} is connected. You can close this tab.</Banner>}
          {saved && <Banner action={<Button size="sm" onClick={() => setSaved(null)}>Dismiss</Button>}>{addedByName.get(saved)?.title ?? displayName(saved)} is on. Agents get its tools on their next task.</Banner>}
          {modelOff && <Banner tone="warn" action={<LinkButton variant="primary" href="#/settings/model">Connect a model</LinkButton>}>Aiden needs a model to think with. Connect one first; the rest can wait.</Banner>}
          {sources.error && <Banner tone="danger">{sources.error}</Banner>}
          {g.needs.length > 0 && (
            <Section title="Needs you">
              <ul className="svc-grid needs">
                {g.needs.map((t, i) => {
                  const why = unfinished(t) ? "Saved, not finished: confirm what agents can do." : trouble(t) ?? (tileLine(t) || needOf(t)?.value);
                  return (
                    <li key={t.name} className="svc-card">
                      <ul>
                        <ServiceRow name={t.title} logo={logoOf(t)} onOpen={() => openOne(t.name)} sub={<StatusDot tone={unfinished(t) || trouble(t) ? "needs" : tonesFor(t.view.state)}>{unfinished(t) ? "Not finished" : trouble(t) ? "Needs a fix" : t.view.label}</StatusDot>} />
                      </ul>
                      <p className="svc-why">{why}</p>
                      {t.view.state === "problem" && t.view.why && <Disclosure summary="Details">{t.view.why}</Disclosure>}
                      <div className="svc-foot">
                        <span className="svc-sub">{usedBy(t)}</span>
                        <span className="svc-acts">{needAction(t, fixFirst && i === 0)}</span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Section>
          )}
          {g.connected.length > 0 && (
            <Section title="Connected">
              <ul className="svc-grid">
                {g.connected.map((t) => {
                  const need = needOf(t);
                  const toFix = (t.lines ?? []).filter((l) => l.state !== "ok").length;
                  return (
                    <ServiceRow
                      key={t.name}
                      name={t.title}
                      logo={logoOf(t)}
                      onOpen={() => openOne(t.name)}
                      sub={need ? `${need.value}${toFix > 1 ? ` · ${toFix} to fix` : ""}` : t.view.state === "retrying" ? <StatusDot tone="idle">{tileLine(t)}</StatusDot> : `${addedByName.has(t.name) ? "Added by you · " : ""}${usedBy(t)}`}
                    >
                      {need?.hint && <a className="btn sm" href={need.hint}>{need.label}</a>}
                      {t.view.state === "retrying" && check(t)}
                      <Button size="sm" aria-label={`Manage ${t.title}`} onClick={() => openOne(t.name)}>Manage</Button>
                    </ServiceRow>
                  );
                })}
              </ul>
            </Section>
          )}
          <Suggestions />
          {mods?.problems.map((p) => <Banner key={p} tone="warn">{p}</Banner>)}
          <ServiceGallery waiting={g.notConnected} offered={offeredOf(mods)} all={all} added={d.added} onOpen={openOne} action={(t) => actionOf(t)} onStarted={started} />
          {(loose.length > 0) && (
            <Section title="Other saved copies">
              <SourceList sources={sources} rows={loose} coverage={[]} />
            </Section>
          )}
          {g.extras.length > 0 && (
            <Disclosure summary={`Optional extras (${g.extras.length})`}>
              <ul className="svc-grid">
                {g.extras.map((t) => (
                  <ServiceRow key={t.name} name={t.title} logo={logoOf(t)} onOpen={() => openOne(t.name)} sub={t.setup?.skipped ? "Skipped for now: set it up whenever you like." : t.about}>
                    {actionOf(t)}
                  </ServiceRow>
                ))}
              </ul>
            </Disclosure>
          )}
          {g.builtIn.length > 0 && (
            <Disclosure summary={`Built in (${g.builtIn.length})`}>
              <ul className="svc-grid">
                {g.builtIn.map((t) => (
                  <ServiceRow key={t.name} name={t.title} logo={logoOf(t)} onOpen={() => openOne(t.name)} sub={t.view.why ?? (t.kind === "service" ? usedBy(t) : undefined)} />
                ))}
              </ul>
            </Disclosure>
          )}
        </>
      )}
      {d && d.organisations.length > 0 && (
        <p className="setup-hint conn-org">
          {d.organisations.find((o) => o.id === d.organisation.chosen) ? `Signing in with ${d.organisations.find((o) => o.id === d.organisation.chosen)?.name}'s apps` : "Your organisation can supply the sign-in apps"} · <button type="button" className="conn-name" onClick={() => setOrg(true)}>{d.organisation.chosen ? "Change organisation" : "Choose organisation"}</button>
        </p>
      )}
      {d && (
        <Dialog open={org} onClose={() => setOrg(false)} title="Your organisation" actions={<Button onClick={() => setOrg(false)}>Close</Button>}>
          <OrganisationPicker choices={d.organisations} chosen={d.organisation.chosen} suggested={d.organisation.suggested} onApplied={() => { setOrg(false); void q.reload(); }} compact />
        </Dialog>
      )}
      {sel && !unfinished(sel) && <Detail t={sel} sources={sources} failure={failed && failed.connection === sel.name ? <SignInFailed why={failed.why} t={sel} onDismiss={dismissFailed} /> : undefined} addedTile={addedByName.get(sel.name)} onClose={() => setOpen(null)} reload={q.reload} />}
    </main>
  );
}

function Detail({ t, sources, failure, addedTile, onClose, reload }: { t: ConnectionTile; sources: Sources; failure?: React.ReactNode; addedTile: AddedTile | undefined; onClose: () => void; reload: () => Promise<void> }) {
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
        <Section title="Saved copy for search">
          <FieldRow title="Keep a saved copy" help={`Copied to your own server. Agents read ${t.title} live either way; an agent that needs the copy turns it on itself and says so.`}>
            <Switch on={t.bulkIngest} label="Keep a saved copy" onChange={(on) => void act(() => connectionsApi.ingest(t.name, on))} disabled={busy} />
          </FieldRow>
          <SourceList sources={sources} rows={sources.rows.filter((r) => r.connection === t.name)} coverage={sources.coverage.filter((c) => c.connection === t.name)} />
        </Section>
        {!addedTile && t.tools.read + t.tools.write > 0 && <ConnectionTools connection={t.name} title={t.title} />}
        {addedTile && <ListedPanel tile={addedTile} primary={t.view.state === "connected"} reload={reload} onRemoved={onClose} />}
        {ways.length > 0 && (
          <p className="setup-hint">
            <a href={`#/connections/setup/${t.module}?flow=${encodeURIComponent(ways[0]!.id)}`}>{ways[0]!.label} setup</a>
            {ways.slice(1).map((w) => (
              <span key={w.id}>{" · "}<a href={`#/connections/setup/${t.module}?flow=${encodeURIComponent(w.id)}`}>Advanced: {w.label}</a></span>
            ))}
          </p>
        )}
        <Disclosure summary="Technical details">
          <Facts items={[["Connected", t.connectedAt ? when(t.connectedAt) : null], ["Last worked", t.lastOkAt ? when(t.lastOkAt) : null], ["Account", t.account], ["Module", t.module || null], ["Name", t.name]]} />
        </Disclosure>
      </div>
    </Dialog>
  );
}
