// An owner-added connection's own sections in its detail: the tools (which are on, how each is treated), who uses it, Review
// every call and Remove. Save changes replaces the connection on the revision this page read (a change made elsewhere since
// is refused, not overwritten) and then files who uses it as one settings save. No key or secret is held here: a replace
// sends none, so the kernel keeps the stored one.
import { useEffect, useState } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { accessOf, addedApi, grantsOf, saveAdded, type Access, type AddedTile, type Grants } from "./kernel-added";
import { ToolsEditor, WhoUses, type ToolRow } from "./ListedParts";
import { canWriteGrants, cleanGrants } from "./AddConnection";
import { Banner, Button, Switch } from "./ui";
import "./listed-connections.css";

const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : e instanceof Error ? e.message : String(e));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `primary`: Save changes is the dialog's one primary action only when the connection needs nothing else from the owner. */
export function ListedPanel({ tile, primary, reload, onRemoved, onSignIn }: { tile: AddedTile; primary: boolean; reload: () => Promise<void>; onRemoved: () => void; onSignIn: () => void }) {
  const { def, name } = tile;
  const [tools, setTools] = useState<ToolRow[]>(def.tools);
  const [reviewAll, setReviewAll] = useState(def.reviewAll);
  // Who held what when the dialog read it, and the owner's choices on top: only an agent the owner changed is saved.
  const [seen, setSeen] = useState<Access[] | null>(null);
  const [grants, setGrants] = useState<Grants>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [confirm, setConfirm] = useState(false);
  const fail = (e: unknown) => (e instanceof SignInRequired ? onSignIn() : setError(message(e)));

  // Who holds what now, as the kernel lists it: read on opening and after a save that left nothing unsaved.
  const loadAccess = async () => {
    const a = await accessOf(name);
    setSeen(a);
    setGrants(grantsOf(a));
  };
  useEffect(() => void loadAccess().catch(fail), [name]);

  const was = grantsOf(seen ?? []);
  const dirty = !same(tools.map(({ name: n, class: c, on }) => ({ n, c, on })), def.tools.map((t) => ({ n: t.name, c: t.class, on: t.on }))) || reviewAll !== def.reviewAll || (seen !== null && !same(grants, was));
  const choices = (seen ?? []).map((a) => a.agent);
  // The destructive tools any agent may be given by name: those the kernel lists on this connection.
  const destructive = [...new Set((seen ?? []).flatMap((a) => a.tools.filter((t) => t.class === "destructive").map((t) => t.name)))];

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
    const wasOn = new Map(def.tools.filter((t) => t.on).map((t) => [t.name, t.class]));
    // Tools the save switches off or reclassifies: no agent keeps them on the old terms.
    const changed = [...wasOn].filter(([n, c]) => !list.some((t) => t.name === n && t.on && t.class === c)).map(([n]) => n).concat(def.kind === "http" && reviewAll && !def.reviewAll ? ["get"] : []);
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
        changed,
        replace: () =>
          addedApi.save({
            name,
            label: def.label,
            kind: def.kind,
            url: def.url,
            auth: def.auth,
            tools: list,
            revision: def.revision,
            ...(def.guide ? { guide: def.guide } : {}),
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
      await addedApi.remove(name, def.revision);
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
        {tools.length ? <ToolsEditor tools={tools} onChange={setTools} disabled={busy !== ""} /> : <p className="lc-muted">{def.auth.mode === "oauth" ? "Connect it first: its tools appear once it is signed in." : "It lists no tools yet."}</p>}
        <div className="lc-row"><Button disabled={busy !== ""} onClick={() => void refresh()}>{busy === "refresh" ? "Looking…" : "Refresh tools"}</Button></div>
      </section>
      <section className="lc-step">
        <h3>Who uses it</h3>
        {seen === null ? <p className="lc-muted">Loading…</p> : <WhoUses agents={choices} grants={grants} onChange={setGrants} destructive={destructive} disabled={busy !== ""} canWrite={canWriteGrants(def.kind, tools)} />}
      </section>
      {def.kind === "http" && (
        <label className="lc-switch">
          <Switch on={reviewAll} onChange={setReviewAll} disabled={busy !== ""} label="Review every call" />
          <span><b>Review every call</b><span className="lc-muted"> Reads are free and everything else is reviewed. Turn this on if even this API's GET calls change things.</span></span>
        </label>
      )}
      <div className="lc-row">
        <Button variant={primary && dirty ? "primary" : undefined} disabled={!dirty || busy !== "" || seen === null} onClick={() => void save()}>{busy === "save" ? "Saving…" : "Save changes"}</Button>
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
