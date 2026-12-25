// Add › Manage sources: where add-ons come from besides AidenHQ. A source you add is held at a commit; adding, moving and
// removing each save a revision with Undo.
import { useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { modulesApi, type MarketplaceRow } from "./kernel-modules";
import type { useLiveSave } from "./live-save";
import { titleOf } from "./shared/library-title";
import { Banner, Button, Input, Tag } from "./ui";
import "./library.css";
import { errText } from "./util.js";

export const marketName = (m: string) => (m === "aidenhq" ? "AidenHQ" : titleOf(m));

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
type Live = ReturnType<typeof useLiveSave>;
type Draft = { name: string; url: string; ref: string };

/**
 * Where modules come from. AidenHQ, your own modules and the Library update with AidenHQ; each source you add is held at the commit
 * its branch or tag names when you add it (the board looks that up: nobody pastes a hash) and moves only when you move it. Each add, move and removal is a saved revision (Undo on the receipt above); a
 * source an enabled module runs from stays until that module is turned off.
 */
export function Marketplaces({ rows, error, live }: { rows: MarketplaceRow[] | undefined; error: string; live: Live }) {
  // `adding` is the new source's form; `moving` the name of the source whose commit is being changed.
  const [adding, setAdding] = useState<Draft | null>(null);
  const [moving, setMoving] = useState<{ name: string; ref: string } | null>(null);
  const [problem, setProblem] = useState("");
  const [looking, setLooking] = useState(false);
  const save = async (name: string, value: { url: string; sha: string } | null, base: number) => live.save([{ subject: { kind: "marketplace", name }, value, base }]);
  // The lookup now in flight: Cancel (or a newer lookup) takes its turn, so the old one's answer neither saves nor touches the form.
  const turn = useRef(0);
  const cancel = (close: () => void) => (turn.current++, setLooking(false), close());
  // The commit comes from the kernel: a branch or tag (blank: the default branch) resolved at the moment of the save.
  const pin = async (url: string, ref: string, then: (sha: string, rev: number) => Promise<string | false>, name?: string) => {
    const mine = ++turn.current;
    setLooking(true);
    setProblem("");
    try {
      const { sha, rev } = await modulesApi.resolveMarketplace(url, ref.trim() || undefined, name);
      return turn.current === mine && (await then(sha, rev));
    } catch (e) {
      if (turn.current === mine) setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
      return false;
    } finally {
      if (turn.current === mine) setLooking(false);
    }
  };
  const add = async () => {
    // A name saved and removed before keeps its revision: the kernel says which one this add is based on.
    if (adding && (await pin(adding.url.trim(), adding.ref, (sha, rev) => save(adding.name.trim(), { url: adding.url.trim(), sha }, rev), adding.name.trim()))) setAdding(null);
  };
  const move = async (m: MarketplaceRow) => {
    if (moving && (await pin(m.url, moving.ref, (sha) => save(m.name, { url: m.url, sha }, m.rev)))) setMoving(null);
  };
  const valid = adding && NAME.test(adding.name.trim()) && /^https:\/\/\S/.test(adding.url.trim());
  return (
    <section className="lib-sources" aria-labelledby="library-sources-h">
      <h2 id="library-sources-h">Sources</h2>
      <p className="lib-sources-built">What comes with AidenHQ, and what you made yourself, update with AidenHQ. Each source you add is read at the newest commit at least 7 days old on its branch or tag (a commit you name is used as given), and moves only when you move it.</p>
      {error && !rows && <Banner tone="danger">Couldn't load the sources: {error}</Banner>}
      {problem && <Banner tone="danger">{problem}</Banner>}
      {rows && (rows.length ? (
        <div className="st-card">
          {rows.map((m) => (
            <div key={m.name} className="st-device">
              <span className="st-device-name">{marketName(m.name)}</span>
              <span className="muted">{m.url.replace(/^https:\/\//, "")} at <code>{m.sha.slice(0, 10)}</code></span>
              {m.usedBy.length > 0 && <Tag>In use by {m.usedBy.join(", ")}</Tag>}
              {moving?.name === m.name ? (
                <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void move(m))}>
                  <Input aria-label={`Branch or tag for ${marketName(m.name)}`} placeholder="Branch or tag (blank: default branch)" spellCheck={false} value={moving.ref} onChange={(e) => setMoving({ name: m.name, ref: e.target.value })} />
                  <Button type="submit" variant="primary" size="sm" disabled={live.busy || looking}>{looking ? "Looking up…" : "Move"}</Button>
                  <Button variant="quiet" size="sm" onClick={() => cancel(() => setMoving(null))}>Cancel</Button>
                </form>
              ) : (
                <>
                  <Button variant="quiet" size="sm" onClick={() => (setProblem(""), setMoving({ name: m.name, ref: "" }))}>Move</Button>
                  <Button variant="quiet" size="sm" disabled={live.busy} onClick={() => void save(m.name, null, m.rev)}>Remove</Button>
                </>
              )}
            </div>
          ))}
        </div>
      ) : <p className="mod-none">No source added yet.</p>)}
      {adding ? (
        <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void add())}>
          <Input aria-label="Source name" placeholder="Name (lowercase)" spellCheck={false} value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
          <Input type="url" aria-label="Source address" placeholder="https://github.com/org/repo" spellCheck={false} value={adding.url} onChange={(e) => setAdding({ ...adding, url: e.target.value })} />
          <Input aria-label="Source branch or tag" placeholder="Branch or tag (blank: default branch)" spellCheck={false} value={adding.ref} onChange={(e) => setAdding({ ...adding, ref: e.target.value })} />
          <Button type="submit" variant="primary" disabled={live.busy || looking || !valid}>{looking ? "Looking up…" : "Add source"}</Button>
          <Button variant="quiet" onClick={() => cancel(() => setAdding(null))}>Cancel</Button>
        </form>
      ) : (
        <div className="st-inline"><Button onClick={() => (setProblem(""), setAdding({ name: "", url: "", ref: "" }))}>Add a source</Button></div>
      )}
    </section>
  );
}
