// An owner-added connection's own sections in its detail: the tools (which are on, how each is treated), who uses it, Review
// every call and Remove. Save changes replaces the connection on the revision this page read (a change made elsewhere since
// is refused, not overwritten) and then files who uses it as one settings save. No key or secret is held here: a replace
// sends none, so the kernel keeps the stored one.
import { same } from "./format";
import { useEffect, useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { accessOf, addedApi, grantsOf, saveAdded, type Access, type AddedTile, type Grants } from "./kernel-added";
import { ToolsEditor, WhoUses, type ToolRow } from "./ListedParts";
import { canWriteGrants, cleanGrants, GUIDE_MAX } from "./AddConnection";
import { Banner, Button, Disclosure, Switch } from "./ui";
import "./listed-connections.css";
import { errText } from "./util";

const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : errText(e));
/** The tools a save switches off or serves in another class (and `get` when Review every call turns on): the kernel takes their grants. */
const changedTools = (was: ToolRow[], now: { name: string; class: string; on: boolean }[], dropsGet: boolean) =>
  was.filter((t) => t.on && !now.some((n) => n.name === t.name && n.on && n.class === t.class)).map((t) => t.name).concat(dropsGet ? ["get"] : []);

/** `primary`: Save changes is the dialog's one primary action only when the connection needs nothing else from the owner. */
export function ListedPanel({ tile, primary, reload, onRemoved }: { tile: AddedTile; primary: boolean; reload: () => Promise<void>; onRemoved: () => void }) {
  const { def, name } = tile;
  // An HTTP API's tools are served in fixed classes (get reads, request is reviewed): the editor shows those, not a choice.
  const shown = (d: AddedTile["def"]): ToolRow[] => d.tools.map((t) => (d.kind === "http" ? { ...t, class: t.name === "get" ? "read" : "destructive" } : t));
  // The draft and the definition it was made from stay together: a refreshed definition replaces a clean draft, and a draft
  // the owner has edited keeps its own revision, so saving it is refused if the connection moved on, never applied over it.
  const [origin, setOrigin] = useState({ tools: shown(def), reviewAll: def.reviewAll, guide: def.guide ?? "", revision: def.revision });
  const [tools, setTools] = useState<ToolRow[]>(origin.tools);
  const [reviewAll, setReviewAll] = useState(origin.reviewAll);
  const [guide, setGuide] = useState(origin.guide);
  const edited = (o: typeof origin) => !same(tools.map(({ name: n, class: c, on }) => [n, c, on]), o.tools.map((t) => [t.name, t.class, t.on])) || reviewAll !== o.reviewAll || guide.trim() !== o.guide.trim();
  // Who held what when the dialog read it, and the owner's choices on top: only an agent the owner changed is saved.
  const [seen, setSeen] = useState<Access[] | null>(null);
  const [grants, setGrants] = useState<Grants>({});
  const pending = seen !== null && !same(grants, grantsOf(seen));
  useEffect(() => {
    if (def.revision === origin.revision) return;
    const next = { tools: shown(def), reviewAll: def.reviewAll, guide: def.guide ?? "", revision: def.revision };
    if (!edited(next)) setOrigin(next);
    else if (!edited(origin) && !pending) {
      setOrigin(next);
      setTools(next.tools);
      setReviewAll(next.reviewAll);
      setGuide(next.guide);
      void loadAccess(true).catch(fail);
    }
  }, [def.revision]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [confirm, setConfirm] = useState(false);
  const fail = (e: unknown) => (setError(message(e)));

  // Who holds what now, as the kernel lists it: read on opening and after a save that left nothing unsaved.
  // A background read (`keepEdits`) replaces an agent's row only where the owner has not touched it since the last read.
  const seenNow = useRef<Access[] | null>(null);
  const merged = (fresh: Grants, before: Grants) => (now: Grants) => {
    const out: Grants = {};
    for (const id of new Set([...Object.keys(fresh), ...Object.keys(now), ...Object.keys(before)])) {
      const pick = same(now[id] ?? null, before[id] ?? null) ? fresh[id] : now[id];
      if (pick) out[id] = pick;
    }
    return out;
  };
  const loadAccess = async (keepEdits = false) => {
    const a = await accessOf(name);
    const fresh = grantsOf(a);
    setGrants(keepEdits ? merged(fresh, grantsOf(seenNow.current ?? [])) : fresh);
    seenNow.current = a;
    setSeen(a);
  };
  useEffect(() => void loadAccess().catch(fail), [name]);

  const was = grantsOf(seen ?? []);
  const guideTooLong = guide.trim().length > GUIDE_MAX;
  const dirty = edited(origin) || (seen !== null && !same(grants, was));
  const choices = (seen ?? []).map((a) => a.agent);
  // The destructive tools any agent may be given by name: those the kernel lists on this connection.
  const destructive = [...new Set((seen ?? []).flatMap((a) => a.tools.filter((t) => t.class === "destructive").map((t) => t.name)))];

  // Signed in with no tools yet: the vendor's tools are looked up once, as they come in off for the owner to switch on.
  const looked = useRef(false);
  useEffect(() => {
    if (primary && tools.length === 0 && !looked.current && busy === "") {
      looked.current = true;
      void refresh();
    }
  }, [primary, tools.length]);

  const refresh = async () => {
    setBusy("refresh");
    setError("");
    setNote("");
    try {
      const r = await addedApi.refresh(name);
      const have = new Set(tools.map((t) => t.name));
      // A tool the server now offers that isn't saved yet comes in off: the owner confirms it before any agent can use it.
      const fresh: ToolRow[] = r.tools.filter((t) => !have.has(t.name)).map((t) => ({ name: t.name, class: t.proposed, on: false, description: t.description, isNew: true }));
      const described = new Map(r.tools.map((t) => [t.name, t.description]));
      setTools([...tools.map((t) => ({ ...t, description: described.get(t.name) ?? t.description })), ...fresh]);
      setNote(fresh.length ? `${fresh.length} new tool${fresh.length === 1 ? "" : "s"} found. They are off until you switch them on.` : "No new tools.");
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };

  const save = async () => {
    if (!seen) return;
    setBusy("save");
    setError("");
    setNote("");
    const list = tools.map(({ name: n, class: c, on }) => ({ name: n, class: c, on }));
    // The cleaning (a choice a tool list can no longer give) applies only to agents the owner changed.
    const cleaned = cleanGrants(grants, list, def.kind);
    const picked: Grants = {};
    for (const id of new Set([...Object.keys(grants), ...Object.keys(was)])) {
      const g = same(grants[id], was[id]) ? grants[id] : cleaned[id];
      if (g) picked[id] = g;
    }
    try {
      await saveAdded({
        name,
        seen,
        was,
        grants: picked,
        changed: changedTools(origin.tools, list, def.kind === "http" && reviewAll && !def.reviewAll),
        replace: () =>
          addedApi.save({
            name,
            label: def.label,
            kind: def.kind,
            url: def.url,
            auth: def.auth,
            tools: list,
            revision: origin.revision,
            ...(guide.trim() ? { guide: guide.trim() } : {}),
            ...(def.kind === "http" ? { reviewAll } : {}),
            ...(def.testPath ? { testPath: def.testPath } : {}),
          }),
      });
      await loadAccess();
      setNote("Saved.");
    } catch (e) {
      fail(e);
    }
    // The connection may be saved while its grants were not: the list moves on, and what still needs saving stays here.
    await reload().catch(fail);
    setBusy("");
  };

  const remove = async () => {
    setBusy("remove");
    setError("");
    try {
      await addedApi.remove(name, origin.revision);
      await reload();
      onRemoved();
    } catch (e) {
      fail(e);
      setBusy("");
    }
  };

  return (
    <div className="lc-dialog">
      {error && <Banner tone="danger">{error}</Banner>}
      {note && <p className="lc-muted" role="status">{note}</p>}
      <section className="lc-step">
        <h3>Tools</h3>
        {tools.length ? <ToolsEditor tools={tools} onChange={setTools} disabled={busy !== ""} fixedClass={def.kind === "http"} /> : <p className="lc-muted">{def.auth.mode === "oauth" ? "Connect it first: its tools appear once it is signed in." : "It lists no tools yet."}</p>}
        <div className="lc-row"><Button disabled={busy !== ""} onClick={() => void refresh()}>{busy === "refresh" ? "Looking…" : "Refresh tools"}</Button></div>
      </section>
      <section className="lc-step">
        <h3>Who uses it</h3>
        {seen === null ? <p className="lc-muted">Loading…</p> : <WhoUses agents={choices} grants={grants} onChange={setGrants} destructive={destructive} disabled={busy !== ""} canWrite={canWriteGrants(def.kind, tools)} />}
      </section>
      <section className="lc-step">
        <h3>What agents know about it</h3>
        <textarea className="ui-input lc-docs" rows={6} value={guide} disabled={busy !== ""} aria-label="What agents know about it" onChange={(e) => setGuide(e.target.value)} />
        <p className="lc-muted">Your notes on what it is for and how to use it. Agents with access read the first 3,000 characters.</p>
        {guideTooLong && <Banner tone="danger">The notes are over {GUIDE_MAX.toLocaleString("en-US")} characters: shorten them to save.</Banner>}
      </section>
      <Disclosure summary="About this connection">
        <dl className="lc-about">
          <dt>Kind</dt>
          <dd>{def.kind === "http" ? "Web API" : "MCP server"}</dd>
          <dt>Sign-in</dt>
          <dd>{def.auth.mode === "oauth" ? "Sign in with the service" : def.auth.mode === "header" ? `Key or token in ${def.auth.header}` : "None"}</dd>
        </dl>
      </Disclosure>
      {def.kind === "http" && (
        <label className="lc-switch">
          <Switch on={reviewAll} onChange={setReviewAll} disabled={busy !== ""} label="Review every call" />
          <span><b>Review every call</b><span className="lc-muted"> Reads are free and everything else is reviewed. Turn this on if even this API's GET calls change things.</span></span>
        </label>
      )}
      <div className="lc-row">
        <Button variant={primary && dirty ? "primary" : undefined} disabled={!dirty || guideTooLong || busy !== "" || seen === null} onClick={() => void save()}>{busy === "save" ? "Saving…" : "Save changes"}</Button>
        {confirm ? (
          <>
            <Button variant="danger" disabled={busy !== ""} onClick={() => void remove()}>Remove {tile.title}</Button>
            <Button variant="quiet" onClick={() => setConfirm(false)}>Keep it</Button>
          </>
        ) : (
          <Button variant="quiet" disabled={busy !== ""} onClick={() => setConfirm(true)}>Remove</Button>
        )}
      </div>
      {confirm && <p className="lc-muted">Removing {tile.title} signs it out and takes its tools from every agent.</p>}
    </div>
  );
}
