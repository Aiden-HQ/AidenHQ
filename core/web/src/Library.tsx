// Agents › Library (#/agents/library): the modules the owner's marketplaces list that aren't installed. Install adds one at the commit
// the marketplace pins, turned on, as a settings revision (Undo on the receipt); what it needs is connected on the Connections door.
// `?entry=<name>` opens that listing's dialog (Aiden's suggestions link there).
import { useEffect, useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { modulesApi, type ConsentShown, type Listing, type MarketplaceRow } from "./kernel-modules";
import { SavedReceipt, useLiveSave } from "./live-save";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { QueryPage } from "./QueryPage";
import { titleOf } from "./shared/library-title";
import { Banner, Button, Dialog, EmptyState, Input, PageHeader, safeHref, Section, Segmented, Tag, Tile, TileGrid } from "./ui";
import "./modules.css";
import "./library.css";
import { errText } from "./util.js";

export { titleOf };
const isEntry = (l: Listing, key: string) => l.name === key || `${l.name}@${l.marketplace}` === key;
const market = (m: string) => (m === "aidenhq" ? "AidenHQ" : titleOf(m));
const CLASS_WORD = { serious: "Serious", notable: "Reads or reaches out", plain: "Plain" } as const;
/** The source at the pinned commit, for a person to read before they trust it (a GitHub repository only). */
function sourceLink(l: Listing): string | undefined {
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(l.from.url)?.[1];
  return repo ? `https://github.com/${repo}/tree/${l.sha}/${l.from.path}`.replace(/\/$/, "") : undefined;
}
/** What the owner read: the listing at its repository, folder and commit. The acknowledgment and the install are for exactly this. */
const pinOf = (l: Listing) => ({ url: l.from.url, path: l.from.path, sha: l.sha });
const pinKey = (l: Listing) => `${l.marketplace}/${l.name}@${l.from.url}#${l.from.path}@${l.sha}`;

export function LibraryView({ entry }: { entry?: string }) {
  const q = useQuery(QUERIES.modules);
  const sources = useQuery(QUERIES.marketplaces);
  const reload = () => Promise.all([q.reload(), sources.reload()]);
  // The install, and a source's add, move or removal, are settings revisions: the receipt's Undo takes them back.
  const live = useLiveSave(reload);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<"all" | "recipes" | "modules">("all");
  const [gone, setGone] = useState<string | null>(null);
  const conn = useQuery(QUERIES.connections).data;
  // Custom connections the owner added are listed apart from the module tiles: both count as connected.
  const tiles = conn && [...conn.tiles, ...conn.added];
  const [open, setOpen] = useState<string | null>(entry ?? null);
  const [installing, setInstalling] = useState(false);
  const [problem, setProblem] = useState("");
  const [moved, setMoved] = useState(false);
  // The listing (and commit) the owner ticked for: a refreshed library that pins another one asks again.
  const [understood, setUnderstood] = useState("");
  // What installing the open listing hands out on this server (its install run and rolled back), for the pin it was read at.
  const [access, setAccess] = useState<{ key: string; got: ConsentShown } | null>(null);
  const [checking, setChecking] = useState("");
  useEffect(() => setOpen(entry ?? null), [entry]);
  useEffect(() => (setMoved(false), setUnderstood(""), setProblem(""), setAccess(null)), [open]);
  const check = async (l: Listing) => {
    setChecking(pinKey(l));
    setProblem("");
    try {
      setAccess({ key: pinKey(l), got: await modulesApi.installConsent(l.marketplace, l.name, pinOf(l)) });
    } catch (e) {
      if (e instanceof HttpStatusError && e.code === "moved") (setMoved(true), setUnderstood(""), await q.reload());
      else setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
    } finally {
      setChecking("");
    }
  };
  const header = <PageHeader title="Library" sub="Modules your marketplaces list. Each is added at the commit its marketplace pins, and you connect what it needs afterwards." />;
  // The open listing's consent is asked once per pin it is read at (a moved listing is a new pin, asked again).
  const opened = open ? q.data?.library.find((l) => isEntry(l, open)) : undefined;
  const openedKey = opened ? pinKey(opened) : "";
  useEffect(() => {
    if (opened) void check(opened);
  }, [openedKey]);
  const install = async (l: Listing) => {
    setInstalling(true);
    setProblem("");
    try {
      if (access?.key !== pinKey(l)) return;
      const r = await modulesApi.install(l.marketplace, l.name, pinOf(l), access.got.effective);
      live.adopt(r.revision);
      setOpen(null);
      await q.reload();
    } catch (e) {
      // 409 `moved`: the marketplace pinned another commit while the owner read; the dialog reads the new one.
      if (e instanceof HttpStatusError && e.code === "moved") (setMoved(true), setUnderstood(""), await q.reload());
      else setProblem(e instanceof HttpStatusError ? e.body.why : errText(e));
    } finally {
      setInstalling(false);
    }
  };
  return (
    <QueryPage q={q} what="the library" label="Library" className="mods lib" header={header}>
      {({ library: listings, problems }) => {
        const needle = search.trim().toLowerCase();
        const shown = listings.filter((l) => (!needle || `${l.name} ${l.title} ${l.description}`.toLowerCase().includes(needle)) && (kind === "all" || (kind === "recipes") === l.consent.recipe));
        const target = open ? listings.find((l) => isEntry(l, open)) : undefined;
        // What each listing waits on: the connections it needs that aren't connected yet (unknown until the connections have loaded).
        const connected = new Set((tiles ?? []).filter((t) => t.view.state === "connected").map((t) => t.name));
        const waiting = (l: Listing) => (tiles ? l.consent.needs.filter((n) => !connected.has(n)) : []);
        const ready = shown.filter((l) => !waiting(l).length);
        const blocked = shown.filter((l) => waiting(l).length);
        const missing = entry && !listings.some((l) => isEntry(l, entry)) && gone !== entry ? entry : null;
        const card = (l: Listing) => (
          <Tile key={`${l.marketplace}/${l.name}`} onOpen={() => setOpen(`${l.name}@${l.marketplace}`)} name={l.title} title={l.title} foot={`${market(l.marketplace)} marketplace`} facts={l.consent.needs.length ? <div className="lib-needs">{l.consent.needs.map((n) => <Tag key={n} tone={tiles && !connected.has(n) ? "needs" : "ok"}>{n}{tiles && !connected.has(n) ? ": not connected" : ""}</Tag>)}</div> : undefined} action={<Button size="sm" onClick={() => setOpen(`${l.name}@${l.marketplace}`)}>Install</Button>}>
            {l.description}
          </Tile>
        );
        // The dialog's consent is the one this server computed for the listing's pin; until it arrives, Install waits.
        const effective = target && access?.key === pinKey(target) ? access.got.consent : undefined;
        // A marketplace is a source the owner added, so nothing in it is AidenHQ's own: the serious things it can do are acknowledged.
        const needsBox = !!effective && effective.lines.some((l) => l.class === "serious");
        return (
          <>
            {problems.map((p) => <Banner key={p} tone="warn">{p}</Banner>)}
            {missing && <Banner tone="warn" action={<Button size="sm" variant="quiet" onClick={() => setGone(missing)}>Dismiss</Button>}>The library has no entry called {missing}.</Banner>}
            <div className="mods-bar">
              <input className="mods-search" type="search" placeholder="Search the library" aria-label="Search the library" value={search} onChange={(e) => setSearch(e.target.value)} />
              {listings.some((l) => l.consent.recipe) && <Segmented label="Show" value={kind} onChange={setKind} options={[["all", "All"], ["recipes", "Recipes"], ["modules", "Modules"]]} />}
              <SavedReceipt live={live} />
            </div>
            {shown.length ? (
              <>
                {ready.length > 0 && <Section title={blocked.length ? "Ready to use" : "Available to add"} count={ready.length}><TileGrid>{ready.map(card)}</TileGrid></Section>}
                {blocked.length > 0 && <Section title="Needs a connection" count={blocked.length}><TileGrid>{blocked.map(card)}</TileGrid></Section>}
              </>
            ) : (
              <EmptyState action={needle || kind !== "all" ? <Button onClick={() => (setSearch(""), setKind("all"))}>Clear filters</Button> : <a className="btn" href="#/agents/modules">Back to Modules</a>}>{needle ? <><strong>Nothing matches "{search.trim()}".</strong></> : <><strong>Everything listed is installed.</strong> New listings show here when a marketplace adds one.</>}</EmptyState>
            )}
            <Sources rows={sources.data?.marketplaces} error={sources.error} live={live} />
            <Dialog
              open={target !== undefined}
              onClose={() => (setOpen(null), setProblem(""), location.hash.includes("entry=") && location.replace("#/agents/library"))}
              title={target ? `Install ${target.title}` : "Install"}
              actions={target && (
                <>
                  <Button variant="quiet" onClick={() => setOpen(null)}>Cancel</Button>
                  <Button variant="primary" disabled={installing || !effective || (needsBox && understood !== pinKey(target))} onClick={() => void install(target)}>{installing ? "Installing…" : "Install and turn on"}</Button>
                </>
              )}
            >
            {target && (
              <div className="lib-dialog">
                <Banner tone="warn" action={sourceLink(target) ? <a className="btn" href={safeHref(sourceLink(target)!)} target="_blank" rel="noreferrer noopener">See the code</a> : undefined}>
                    <b>From a source you added: AidenHQ hasn't checked it.</b> It can do everything listed below with your accounts. Install only if you trust {market(target.marketplace)}.
                  </Banner>
                  {moved && <Banner tone="warn">This changed while you were reading. What is shown now is the new one: read it again before you install.</Banner>}
                <p className="lib-dialog-desc">{target.description}</p>
                {target.consent.sample && <blockquote className="lib-sample">{target.consent.sample}</blockquote>}
                <section aria-label="What it can do">
                  <h3 className="lib-h">What it can do</h3>
                  {effective ? (
                    <ul className="lib-plan">
                      {effective.lines.map((l, i) => (
                        <li key={i} className={`lib-line ${l.class}`}>
                          <span className="lib-line-text">{l.text}</span>
                          <span className="lib-line-class">{CLASS_WORD[l.class]}</span>
                        </li>
                      ))}
                      {!effective.lines.length && <li className="lib-line plain"><span className="lib-line-text">Nothing beyond its own settings.</span></li>}
                    </ul>
                  ) : problem ? (
                    <Button size="sm" onClick={() => void check(target)}>Check again</Button>
                  ) : (
                    <p className="mod-none" role="status">Checking what it gets on this server…</p>
                  )}
                </section>
                <div className="lib-facts">
                    {target.consent.needs.length > 0 && (
                      <p className="mod-none">
                        Needs {target.consent.needs.join(", ")} connected{waiting(target).length ? <>; {waiting(target).join(", ")} {waiting(target).length > 1 ? "are" : "is"} not connected yet. Install it first, then connect {waiting(target).length > 1 ? "them" : "it"} on <a href="#/connections">Connections</a>.</> : "."}
                      </p>
                    )}
                    {target.consent.settings.length > 0 && <p className="mod-none">You set {target.consent.settings.map((x) => x.title).join(", ")} after installing.</p>}
                    <p className="mod-none">From the {market(target.marketplace)} marketplace, at commit <code>{target.sha.slice(0, 10)}</code>. You can undo the install for 30 seconds.</p>
                  </div>
                  {needsBox && (
                  <label className="lib-understand">
                    <input type="checkbox" checked={understood === pinKey(target)} onChange={(e) => setUnderstood(e.target.checked ? pinKey(target) : "")} />
                    <span>I understand it can do the serious things listed above, and I trust its source.</span>
                  </label>
                )}
                {problem && <Banner tone="danger">{problem}</Banner>}
              </div>
            )}
          </Dialog>
          </>
        );
      }}
    </QueryPage>
  );
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
type Live = ReturnType<typeof useLiveSave>;
type Draft = { name: string; url: string; ref: string };

/**
 * Where modules come from. AidenHQ, your own modules and the Library update with AidenHQ; each source you add is held at the commit
 * its branch or tag names when you add it (the board looks that up: nobody pastes a hash) and moves only when you move it. Each add, move and removal is a saved revision (Undo on the receipt above); a
 * source an enabled module runs from stays until that module is turned off.
 */
function Sources({ rows, error, live }: { rows: MarketplaceRow[] | undefined; error: string; live: Live }) {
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
  const pin = async (url: string, ref: string, then: (sha: string, rev: number) => Promise<boolean>, name?: string) => {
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
      <p className="lib-sources-built">AidenHQ, your modules and the Library update with AidenHQ. Each source you add is read at the newest commit at least 7 days old on its branch or tag (a commit you name is used as given), and moves only when you move it.</p>
      {error && !rows && <Banner tone="danger">Couldn't load the sources: {error}</Banner>}
      {problem && <Banner tone="danger">{problem}</Banner>}
      {rows && (rows.length ? (
        <div className="st-card">
          {rows.map((m) => (
            <div key={m.name} className="st-device">
              <span className="st-device-name">{market(m.name)}</span>
              <span className="muted">{m.url.replace(/^https:\/\//, "")} at <code>{m.sha.slice(0, 10)}</code></span>
              {m.usedBy.length > 0 && <Tag>In use by {m.usedBy.join(", ")}</Tag>}
              {moving?.name === m.name ? (
                <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void move(m))}>
                  <Input aria-label={`Branch or tag for ${market(m.name)}`} placeholder="Branch or tag (blank: default branch)" spellCheck={false} value={moving.ref} onChange={(e) => setMoving({ name: m.name, ref: e.target.value })} />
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
