// Connections added from a form (Add connection), on Settings > Connections: a tile each, and a dialog with its tools, who
// uses it, Refresh, Reconnect and Remove. A connection a module ships (Glean, Lightdash) shows the same dialog read-only,
// with Refresh. The kernel keeps the list; every change here is the owner's own save (docs/design/connections-simple.md).
import { useEffect, useRef, useState } from "react";
import { SignInRequired, api } from "./api";
import { ConnectButton, connectWord } from "./Connect";
import { canWriteGrants, cleanGrants, authOf, guideOf } from "./AddConnection";
import { ToolsEditor, WhoUses, type ToolRow } from "./ListedParts";
import { useEvents } from "./events";
import { displayName } from "./connections";
import type { AgentChoice, Grants, ListedConnection, RefreshResult, SaveBody } from "./legacy/listed-connections";
import { Banner, Button, Dialog, Disclosure, Section, StatusDot, Switch, Tile, TileGrid, type StatusTone } from "./ui";
import "./listed-connections.css";

type SignInState = { state: string; configured: boolean; since: string; detail?: string; offer?: boolean } | null;
type ListedView = { ready: boolean; agents: AgentChoice[]; connections: ListedConnection[]; signIns: Record<string, SignInState> };

/** The listed connections, read now and again whenever a sign-in lands or the owner saves. */
export function useListed(): [ListedView | null, () => void] {
  const [data, setData] = useState<ListedView | null>(null);
  const load = () => void api.listedConnections().then(setData, () => {});
  useEffect(load, []);
  useEvents(["connections"], load);
  return [data, load];
}

/** A signed-in form connection with no tool on grants agents nothing: it is not merely "Connected". */
const noTools = (c: ListedConnection) => c.origin === "form" && c.kind === "mcp" && c.tools.every((t) => !t.on);
export const wordOf = (c: ListedConnection, s: SignInState | undefined): { tone: StatusTone; word: string } => {
  if (c.auth.mode !== "oauth") return { tone: "ok", word: "Ready" };
  if (!s || s.state === "missing") return { tone: "needs", word: "Needs sign-in" };
  if (s.state === "ok") return noTools(c) ? { tone: "needs", word: "Connected, no tools on" } : { tone: "ok", word: "Connected" };
  if (s.state === "expired") return { tone: "needs", word: "Signed out" };
  return { tone: "idle", word: "Checking" };
};
export const connectable = (c: ListedConnection, s: SignInState | undefined) => ({ id: c.name, label: c.label || displayName(c.name), signIn: s ? { state: s.state, offer: Boolean(s.offer) } : { state: "missing", offer: false }, connect: `/connections/${c.name}/connect` });
/** The form-added connections whose sign-in worked and stopped (expired, as the kernel reports it): the board's banner asks to reconnect them. Never connected is not a lapse. */
export const lapsedListed = (d: ListedView) => d.connections.filter((c) => c.origin === "form" && c.auth.mode === "oauth" && d.signIns[c.name]?.state === "expired");
export const toolWords = (c: ListedConnection) => {
  const on = c.tools.filter((t) => t.on).length;
  return c.kind === "http" ? "Web API" : on ? `${on} tool${on === 1 ? "" : "s"} on` : "No tools on";
};

export function ListedSection({ data, can, open, onOpen, onChanged }: { data: ListedView; can: { signIn: boolean }; open: string | null; onOpen: (name: string | null) => void; onChanged: () => void }) {
  const mine = data.connections.filter((c) => c.origin === "form");
  if (!mine.length) return null;
  const shown = mine.find((c) => c.name === open);
  return (
    <Section title="Added by you" count={mine.length} hint="MCP servers and web APIs you connected from a form.">
      <TileGrid>
        {mine.map((c) => {
          const s = data.signIns[c.name];
          const w = wordOf(c, s);
          // A signed-in connection with no tool on has nothing to Connect: its action opens the dialog, which offers them.
          const empty = s?.state === "ok" && noTools(c);
          const needs = c.auth.mode === "oauth" && w.tone !== "ok" && can.signIn && !empty;
          const used = Object.keys(c.grants).length;
          return (
            <Tile
              key={c.name}
              name={c.name}
              title={c.label || displayName(c.name)}
              onOpen={() => onOpen(c.name)}
              status={<StatusDot tone={w.tone}>{w.word}</StatusDot>}
              tone={w.tone === "needs" ? "needs" : undefined}
              facts={<><span>{used ? `${used} agent${used === 1 ? "" : "s"}` : "No agents yet"}</span><span>{toolWords(c)}</span></>}
              foot={c.kind === "http" ? "Web API" : "MCP server"}
              action={needs ? <ConnectButton c={connectable(c, s)} variant="primary" size="sm" word={connectWord(connectable(c, s).signIn)} /> : empty ? <Button variant="primary" size="sm" onClick={() => onOpen(c.name)}>Add its tools</Button> : undefined}
            >
              {new URL(c.url).host}
            </Tile>
          );
        })}
      </TileGrid>
      {shown && <ListedDialog c={shown} agents={data.agents} signIn={data.signIns[shown.name]} can={can} onClose={() => onOpen(null)} onChanged={onChanged} />}
    </Section>
  );
}

/** One connection: its state, its tools, who uses it. Editable when added here; read-only (Refresh only) when a module ships it. */
export function ListedDialog({ c, agents, signIn, can, onClose, onChanged }: { c: ListedConnection; agents: AgentChoice[]; signIn: SignInState | undefined; can: { signIn: boolean }; onClose: () => void; onChanged: () => void }) {
  const mine = c.origin === "form";
  const [tools, setTools] = useState<ToolRow[]>(c.tools.map((t) => ({ ...t })));
  const [grants, setGrants] = useState<Grants>(c.grants);
  const [guide, setGuide] = useState(c.guide ?? "");
  const [reviewAll, setReviewAll] = useState(Boolean(c.review_all));
  const [busy, setBusy] = useState<"" | "refresh" | "save" | "remove">("");
  const [problem, setProblem] = useState("");
  const [refreshed, setRefreshed] = useState<RefreshResult | null>(null);
  const [asking, setAsking] = useState(false);
  const [dirty, setDirty] = useState(false);
  // The revision this draft started from: a save elsewhere meanwhile makes the kernel refuse this one (409), never overwrite it.
  const [base, setBase] = useState(c.revision);
  // The tools as they are when a Refresh answers, not as they were when it started: switches made meanwhile stay.
  const toolsNow = useRef(tools);
  toolsNow.current = tools;
  // What the kernel holds moved (a save, a Refresh elsewhere): start from it again unless the owner is mid-edit.
  useEffect(() => {
    if (dirty) return;
    setTools(c.tools.map((t) => ({ ...t })));
    setGrants(c.grants);
    setGuide(c.guide ?? "");
    setReviewAll(Boolean(c.review_all));
    setBase(c.revision);
  }, [c]);
  const fail = (e: unknown) => (e instanceof SignInRequired ? setProblem("Your session ended. Sign in again, then try again.") : setProblem((e as Error).message));
  const edit = <T,>(set: (v: T) => void) => (v: T) => (setDirty(true), set(v));

  // `auto`: the Refresh this dialog started itself when its sign-in landed. It never switches a confirmed tool off, so a
  // revision it answers with that is not the draft's came from another session's save.
  const refresh = (auto = false) => {
    setBusy("refresh");
    setProblem("");
    api.refreshConnection(c.name).then((r) => {
      setRefreshed(r);
      if (!r.ok) return setProblem(r.error ?? "It didn't answer.");
      // A tool the owner hasn't confirmed arrives off, marked New; he switches on the ones he wants and saves. A tool whose
      // schema changed under the same name is not known either: its row is replaced, off, so it is confirmed again (the kernel
      // has already held it until this save).
      const current = toolsNow.current;
      const shown = new Map(current.map((t) => [t.name, t]));
      const fresh = r.tools.filter((t) => !t.known && !shown.has(t.name));
      const changed = new Map(r.tools.filter((t) => !t.known && shown.has(t.name)).map((t) => [t.name, t]));
      // Both changes in one update, or the second replaces the first: an added tool keeps its row beside the changed ones.
      if (fresh.length || changed.size) {
        setTools([...current.map((t) => (changed.has(t.name) ? { name: t.name, description: changed.get(t.name)!.description, class: changed.get(t.name)!.proposed, on: false, isNew: true } : t)),
          ...fresh.map((t) => ({ name: t.name, description: t.description, class: t.proposed, on: false, isNew: true }))]);
      }
      // Refresh switched changed tools off, which bumped the revision it answers with: Save is filed against that one. A
      // Refresh that changed nothing (and the automatic one, which switches nothing off) keeps the draft's revision even if
      // another session saved meanwhile: that save is then refused as a conflict instead of restoring grants revoked there.
      if (!auto && changed.size && typeof r.revision === "number" && r.revision !== base) setBase(r.revision);
      if ((fresh.length || changed.size) && mine) setDirty(true);
    }, fail).finally(() => setBusy(""));
  };

  // A form OAuth connection is saved before its sign-in, so its tools are empty until someone asks: signing in offers them
  // here, once, with the same off-until-saved flow as Refresh. A connection with tools already has its owner's answer, and
  // a draft mid-edit keeps its revision: its save must still be refused if another session wrote meanwhile.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || dirty || !mine || c.auth.mode !== "oauth" || signIn?.state !== "ok" || c.tools.length) return;
    asked.current = true;
    refresh(true);
  }, [c.name, signIn?.state, c.tools.length, dirty]);

  const save = () => {
    setBusy("save");
    setProblem("");
    const list = c.kind === "http" ? c.tools.map(({ name, class: k, on }) => ({ name, class: k, on })) : tools.map(({ name, class: k, on }) => ({ name, class: k, on }));
    // The stored secret and client stay as they are: only what changed is sent.
    const auth = c.auth.mode === "header" ? authOf("header", { header: c.auth.header ?? "", value: "", clientId: "", clientSecret: "" }) : c.auth.mode === "oauth" ? authOf("oauth", { header: "", value: "", clientId: c.auth.client_id ?? "", clientSecret: "" }) : authOf("none", { header: "", value: "", clientId: "", clientSecret: "" });
    const body: SaveBody = { name: c.name, label: c.label, kind: c.kind, url: c.url, auth, tools: list, grants: cleanGrants(grants, list, c.kind), revision: base, ...(c.kind === "http" ? { guide: guideOf("", guide), review_all: reviewAll } : {}) };
    api.saveConnection(body).then(() => (setDirty(false), setRefreshed(null), onChanged()), fail).finally(() => setBusy(""));
  };
  const remove = () => {
    setBusy("remove");
    api.removeConnection({ name: c.name, revision: base }).then(() => (setAsking(false), onChanged(), onClose()), (e) => (setAsking(false), fail(e))).finally(() => setBusy(""));
  };

  const w = wordOf(c, signIn);
  const oauth = c.auth.mode === "oauth" && mine && can.signIn;
  const destructive = tools.filter((t) => t.on && t.class === "destructive").map((t) => t.name);
  const fresh = tools.filter((t) => t.isNew).length;
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={c.label || displayName(c.name)}
      actions={
        <>
          {mine && <Button variant="quiet" onClick={() => setAsking(true)} disabled={Boolean(busy)}>Remove</Button>}
          <Button onClick={() => refresh()} disabled={Boolean(busy)}>{busy === "refresh" ? "Checking…" : "Refresh tools"}</Button>
          {mine && <Button variant="primary" onClick={save} disabled={!dirty || Boolean(busy)}>{busy === "save" ? "Saving…" : "Save changes"}</Button>}
        </>
      }
    >
      <div className="lc-dialog">
        <p className="lc-state">
          <StatusDot tone={w.tone}>{w.word}</StatusDot>
          <span className="lc-muted">{c.kind === "http" ? "Web API" : "MCP server"} at <code>{c.url}</code></span>
          {oauth && <ConnectButton c={connectable(c, signIn)} size="sm" variant={signIn?.state === "ok" ? undefined : "primary"} word={connectWord(connectable(c, signIn).signIn)} />}
        </p>
        {!mine && <Banner>Shipped with {c.module ? `the ${c.module} module` : "a module"}. Its tools and grants change in git; Refresh checks what the server offers now.</Banner>}
        {problem && <Banner tone="danger">{problem}</Banner>}
        {fresh > 0 && <Banner>{fresh} new or changed tool{fresh === 1 ? "" : "s"} found. {mine ? "They stay off until you switch them on and save." : "A module's tools are confirmed in git."}</Banner>}
        {refreshed?.ok && !fresh && <Banner>Checked: nothing new.</Banner>}

        {c.kind === "mcp" ? (
          <section className="lc-step">
            <h3>Tools</h3>
            {tools.length ? <ToolsEditor tools={tools} onChange={edit(setTools)} disabled={!mine} /> : <p className="lc-muted">{c.auth.mode === "oauth" && signIn?.state !== "ok" ? "Connect first; its tools appear here for you to confirm." : busy === "refresh" ? "Asking the server for its tools…" : "No tools yet. Any it finds stay off until you switch them on and save."}</p>}
          </section>
        ) : (
          <section className="lc-step">
            <h3>What agents know about it</h3>
            <textarea className="ui-input lc-docs" rows={6} value={guide} disabled={!mine} aria-label="What agents know about it" onChange={(e) => edit(setGuide)(e.target.value)} />
            <label className="lc-switch">
              <Switch on={reviewAll} disabled={!mine} onChange={edit(setReviewAll)} label="Review every call" />
              <span><b>Review every call</b></span>
            </label>
          </section>
        )}

        <section className="lc-step">
          <h3>Who uses it</h3>
          <WhoUses agents={agents} grants={grants} onChange={edit(setGrants)} destructive={destructive} disabled={!mine} canWrite={canWriteGrants(c.kind, tools)} />
        </section>
        <Disclosure summary="About this connection">
          <dl className="st-facts compact">
            <dt>Sign-in</dt>
            <dd>{c.auth.mode === "oauth" ? "Sign in with the service" : c.auth.mode === "header" ? `Key or token in ${c.auth.header ?? "a header"}` : "None"}</dd>
            {c.listed_at && (<><dt>Added</dt><dd>{new Date(c.listed_at).toLocaleDateString()}</dd></>)}
          </dl>
        </Disclosure>
      </div>
      <Dialog open={asking} onClose={() => setAsking(false)} title={`Remove ${c.label || displayName(c.name)}`} actions={<><Button onClick={() => setAsking(false)}>Cancel</Button><Button variant="primary" disabled={busy === "remove"} onClick={remove}>{busy === "remove" ? "Removing…" : "Remove"}</Button></>}>
        <p>Remove this connection? Agents lose its tools at once, and anything waiting for approval on it is refused. You can add it again later.</p>
      </Dialog>
    </Dialog>
  );
}
