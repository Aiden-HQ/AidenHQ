// Step 2 of adding a connection (#/connections/add?saved=<name>): sign in if it asks, then one confirmation of what agents
// may do and who uses it. The tools are looked up by themselves and stay off until "Turn on": each one's treatment comes
// from what the service says about itself, so a person looks first. A connection with no tool saved is unfinished, and the
// Connections page brings it back here; nothing is lost by leaving.
import { useEffect, useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { agentsApi } from "./kernel-agents";
import { addedApi, saveGrants, type AddedTile, type AgentChoice, type Grants, type ToolClass } from "./kernel-added";
import { GUIDE_MAX, Steps } from "./AddConnection";
import { ConnectButton, ConnectDialog, type Launch } from "./Connect";
import { canWriteGrants, cleanGrants, WhoUses, type ToolRow } from "./ListedParts";
import { SkeletonLines } from "./Skeleton";
import { Banner, Button, EmptyState, Field, Input, LinkButton, Select, StatusDot, Switch } from "./ui";
import { Page } from "./settings-ui";
import "./listed-connections.css";
import { errText } from "./util";

const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : errText(e));
/** The one-line "what it's for" and the pasted docs are one guide: the first line is the purpose. */
const guideOf = (purpose: string, docs: string) => [purpose.trim(), docs.trim()].filter(Boolean).join("\n\n");
/** A vendor's tool name in words ("search_tickets" becomes "Search tickets"). */
const words = (tool: string) => tool.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_.\-\s]+/g, " ").trim().toLowerCase().replace(/^./, (c) => c.toUpperCase());

const HTTP_WORDS: Record<string, { title: string; about: string }> = {
  get: { title: "Read from it", about: "Fetch anything under its address" },
  request: { title: "Change things in it", about: "Any other request. Each one is checked first." },
};
type Choice = ToolClass | "off";
const WORD: Record<ToolClass, string> = { read: "Reads", write: "Changes", destructive: "Can't be undone" };
const CHOICES: readonly (readonly [Choice, string])[] = [["off", "Off"], ["read", WORD.read], ["write", WORD.write], ["destructive", WORD.destructive]];

/** An agent a new connection starts with (`start`): the team's lead reads, the chief-of-staff module's researcher reads and changes. */
type User = AgentChoice & { start?: "read" | "write" };

/** A connection's first tools are confirmed once; after that its details are where they change. Decided as the step opens: this
 *  step's own save puts tools on while it is still saving who uses it. */
export function ConfirmConnection(p: Parameters<typeof Confirm>[0]) {
  const [wasOn] = useState(p.tile.def.tools.length > 0);
  if (!wasOn) return <Confirm {...p} />;
  return (
    <main className="ui-page conn-page">
      <EmptyState action={<LinkButton href={`#/connections?connect=${encodeURIComponent(p.tile.name)}`}>Manage {p.tile.title}</LinkButton>}><strong>{p.tile.title} is already on.</strong></EmptyState>
    </main>
  );
}

function Confirm({ tile, launch, onLaunchDone, onStale, failure, onDone, onChange, onRemoved, onLater }: {
  tile: AddedTile;
  /** The sign-in step 1 opened. */
  launch?: Launch;
  onLaunchDone: () => void;
  /** The connection changed since this page read it. */
  onStale: () => void;
  failure?: React.ReactNode;
  onDone: () => void;
  onChange: () => void;
  onRemoved: () => void;
  onLater: () => void;
}) {
  const { def, name, title } = tile;
  const http = def.kind === "http";
  const signedIn = def.auth.mode !== "oauth" || tile.view.state === "connected";
  const c = { id: name, label: title, signin: tile.signin };
  const [busy, setBusy] = useState("");
  // Turned on, but who uses it didn't save: only the way out remains.
  const [halfDone, setHalfDone] = useState(false);
  // This page's own save moves the revision: what it is saving stays as shown.
  const turnedOn = busy === "on" || halfDone;
  // The tools with the revision they were looked up on. They are shown and saved only while the definition on this page is
  // that revision: after a change made elsewhere the page is read again, then the tools.
  const [found, setFound] = useState<{ revision: number; tools: ToolRow[] } | null>(null);
  const tools = found && (turnedOn || found.revision === def.revision) ? found.tools : null;
  const setTools = (next: ToolRow[]) => setFound((f) => f && { ...f, tools: next });
  // Only the latest lookup answers.
  const latest = useRef(0);
  const [looking, setLooking] = useState(false);
  const [lookError, setLookError] = useState("");
  const look = async () => {
    const mine = ++latest.current;
    setLooking(true);
    setLookError("");
    try {
      const r = await addedApi.refresh(name);
      if (mine !== latest.current) return;
      // Proposed on, except what can't be undone: nothing is served until "Turn on" saves it.
      setFound({ revision: r.revision, tools: r.tools.map((t) => ({ name: t.name, description: t.description, class: t.proposed, on: http || t.proposed !== "destructive" })) });
      if (r.revision !== def.revision) onStale();
    } catch (e) {
      if (mine === latest.current) setLookError(message(e));
    } finally {
      if (mine === latest.current) setLooking(false);
    }
  };
  const looked = useRef(0);
  useEffect(() => {
    if (signedIn && !turnedOn && looked.current !== def.revision) {
      // A change made elsewhere starts over from the saved definition.
      if (looked.current) {
        setPurpose("");
        setDocs(def.guide ?? "");
        setReviewAll(def.reviewAll);
      }
      looked.current = def.revision;
      void look();
    }
  }, [signedIn, def.revision]);

  // null until the team is read: an empty one and an unread one are not the same.
  const [team, setTeam] = useState<User[] | null>(null);
  const [teamError, setTeamError] = useState("");
  const agents = team ?? [];
  const [grants, setGrants] = useState<Grants>({});
  const [others, setOthers] = useState(false);
  const readTeam = () => {
    setTeamError("");
    agentsApi.read().then(
      (a) => {
        const leads = a.roster.filter((r) => r.reportsTo === null && r.state !== "paused" && !r.internal);
        const all = a.roster.map((r): User => {
          const start = leads.length === 1 && r === leads[0] ? "read" : r.module === "chief-of-staff" && r.key === "assistant" ? "write" : undefined;
          return { id: r.id, name: r.name, ...(r.teammate?.job ? { job: r.teammate.job } : {}), ...(start ? { start } : {}) };
        });
        setTeam(all);
        setGrants(Object.fromEntries(all.flatMap((x) => (x.start ? [[x.id, { access: x.start }]] : []))));
      },
      (e) => setTeamError(message(e)),
    );
  };
  useEffect(readTeam, []);

  const [purpose, setPurpose] = useState("");
  const [docs, setDocs] = useState(def.guide ?? "");
  const [reviewAll, setReviewAll] = useState(def.reviewAll);
  const [problem, setProblem] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);

  const served = (tools ?? []).filter((t) => t.on && !(http && reviewAll && t.name === "get"));
  const guide = http ? guideOf(purpose, docs) : "";
  const destructive = served.filter((t) => t.class === "destructive").map((t) => t.name);
  const why = !served.length ? "Switch on at least one thing agents can do." : http && !guide ? "Say in one line what it's for." : guide.length > GUIDE_MAX ? `The docs are over ${GUIDE_MAX.toLocaleString("en-US")} characters: shorten them.` : "";
  const users = agents.filter((a) => a.start);
  const count = (k: ToolClass) => served.filter((t) => t.class === k).length;

  const turnOn = async () => {
    const list = (tools ?? []).map(({ name: n, class: k, on }) => ({ name: n, class: k, on }));
    if (!found || found.revision !== def.revision) return;
    setBusy("on");
    setProblem("");
    try {
      await addedApi.save({
        name,
        label: def.label,
        kind: def.kind,
        url: def.url,
        auth: def.auth,
        tools: list,
        revision: found.revision,
        ...(http ? { guide, reviewAll } : def.guide ? { guide: def.guide } : {}),
        ...(def.testPath ? { testPath: def.testPath } : {}),
      });
    } catch (e) {
      setProblem(message(e));
      setBusy("");
      return;
    }
    try {
      await saveGrants(name, cleanGrants(grants, list, def.kind));
      onDone();
    } catch (e) {
      setProblem(`${title} is on, but who uses it wasn't saved: ${message(e)}. Open it in Connections to choose.`);
      setHalfDone(true);
      setBusy("");
    }
  };

  const remove = async () => {
    setBusy("remove");
    try {
      await addedApi.remove(name, def.revision);
      onRemoved();
    } catch (e) {
      setProblem(message(e));
      setBusy("");
    }
  };
  const removeButtons = confirmRemove ? (
    <>
      <Button variant="danger" disabled={busy !== ""} onClick={() => void remove()}>Remove {title}</Button>
      <Button variant="quiet" onClick={() => setConfirmRemove(false)}>Keep it</Button>
    </>
  ) : (
    <Button variant="quiet" disabled={busy !== ""} onClick={() => setConfirmRemove(true)}>Remove</Button>
  );

  return (
    <Page title={title} sub={<StatusDot tone={signedIn ? "ok" : "needs"}>{signedIn ? (def.auth.mode === "oauth" ? "Signed in" : "Saved") : "Not signed in yet"}</StatusDot>}>
      <div className="lc-form">
        <Steps at={2} />
        {failure}
        {problem && <Banner tone="danger">{problem}</Banner>}
        {!signedIn ? (
          <>
            <p className="lc-muted">{title} is saved. Sign in to see what agents could do with it; nothing is on until you confirm. If the sign-in fails, check the address and how it signs in.</p>
            <div className="lc-actions">
              <ConnectButton c={c} word="Sign in" variant="primary" />
              <Button onClick={onChange}>Change address or sign-in</Button>
              <Button variant="quiet" onClick={onLater}>Finish later</Button>
              {removeButtons}
            </div>
          </>
        ) : (
          <>
            {lookError && <Banner tone="danger">Couldn't read what it can do: {lookError.replace(/[.\s]*$/, "")}. Try again, or change its address or sign-in.</Banner>}
            {!looking && found && !tools && <Banner tone="warn" action={<Button size="sm" onClick={onStale}>Reload</Button>}>{title} was changed elsewhere. Reload to see it as it is now.</Banner>}
            {looking ? (
              <section className="lc-step" aria-busy="true"><p className="lc-muted" role="status">Looking up what it can do…</p><SkeletonLines lines={3} /></section>
            ) : tools && tools.length === 0 ? (
              <Banner tone="warn">It lists nothing agents can do. Check that the address is the service's MCP server.</Banner>
            ) : tools && (
              <section className="lc-step">
                <div className="lc-head">
                  <h2>What agents can do</h2>
                  <span className="lc-muted">{count("read")} read, {count("write") + count("destructive")} change</span>
                </div>
                <p className="lc-muted">{http ? "Changes are checked before they are made." : "These labels come from the service itself, so check them. Only what can't be undone is checked first, and it starts off."}</p>
                <ul className="lc-tool-list">
                  {tools.map((t) => {
                    const w = http ? HTTP_WORDS[t.name] : undefined;
                    const label = w?.title ?? words(t.name);
                    // An HTTP API's two tools keep their class: only on and off are the owner's.
                    const options: readonly (readonly [Choice, string])[] = http ? [["off", "Off"], [t.class, t.class === "read" ? WORD.read : WORD.write]] : CHOICES;
                    return (
                      <li key={t.name} className="lc-pick">
                        <span className="lc-tool-text"><b>{label}</b>{(w?.about ?? t.description) && <span className="lc-tool-desc">{w?.about ?? t.description}</span>}</span>
                        <Select value={t.on ? t.class : "off"} options={options} aria-label={`What ${label} does`} disabled={busy !== ""} onChange={(v) => setTools(tools.map((x) => (x.name !== t.name ? x : v === "off" ? { ...x, on: false } : { ...x, on: true, class: v })))} />
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {http && tools && (
              <section className="lc-step">
                <h2>What agents should know</h2>
                <Field label="What it's for" help="One line, in your words.">{(id) => <Input id={id} value={purpose} placeholder="Our billing system: customers, invoices and refunds" onChange={(e) => setPurpose(e.target.value)} />}</Field>
                <Field label="Its docs" help={`Paste the parts of the API's documentation agents need: paths, fields, rules. Up to ${GUIDE_MAX.toLocaleString("en-US")} characters with the line above.`}>
                  {(id, d) => <textarea id={id} aria-describedby={d} className="ui-input lc-docs" rows={8} value={docs} onChange={(e) => setDocs(e.target.value)} />}
                </Field>
                <label className="lc-switch">
                  <Switch on={reviewAll} onChange={setReviewAll} label="Review every call" />
                  <span><b>Review every call</b><span className="lc-muted"> Turn this on if even this API's GET calls change things.</span></span>
                </label>
              </section>
            )}
            {tools && tools.length > 0 && (
              <section className="lc-step">
                <div className="lc-head">
                  <h2>Who uses it</h2>
                  {!others && agents.length > users.length && <Button size="sm" variant="quiet" onClick={() => setOthers(true)}>Choose others</Button>}
                </div>
                {!team ? (
                  teamError ? <Banner tone="danger" action={<Button size="sm" onClick={readTeam}>Try again</Button>}>Couldn't read your team: {teamError}</Banner> : <p className="lc-muted" role="status">Loading your team…</p>
                ) : others || destructive.length > 0 || !users.length ? (
                  <WhoUses agents={agents} grants={grants} onChange={setGrants} destructive={destructive} canWrite={canWriteGrants(def.kind, tools)} />
                ) : (
                  <ul className="lc-who">
                    {users.map((a) => (
                      <li key={a.id} className="lc-user">
                        <span className="lc-tool-text"><b>{a.name}</b><span className="lc-tool-desc">{a.start === "write" && canWriteGrants(def.kind, tools) ? "Reads and changes" : "Reads"}</span></span>
                        <Switch on={Boolean(grants[a.id])} label={`${a.name} uses it`} onChange={(on) => setGrants((g) => { const next = { ...g }; delete next[a.id]; return on ? { ...next, [a.id]: { access: a.start! } } : next; })} />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            <div className="lc-actions">
              {halfDone ? (
                <Button variant="primary" onClick={onDone}>Done</Button>
              ) : lookError ? (
                <>
                  <Button variant="primary" onClick={() => void look()}>Try again</Button>
                  <Button onClick={onChange}>Change address or sign-in</Button>
                  {removeButtons}
                </>
              ) : (
                <>
                  <Button variant="primary" disabled={!tools || !team || Boolean(why) || busy !== ""} onClick={() => void turnOn()}>{busy === "on" ? "Turning on…" : `Turn on ${title}`}</Button>
                  <Button variant="quiet" onClick={onLater}>Finish later</Button>
                  {tools && why && <span className="lc-muted">{why}</span>}
                  {tools?.length === 0 && <><Button onClick={onChange}>Change address or sign-in</Button>{removeButtons}</>}
                </>
              )}
            </div>
          </>
        )}
      </div>
      {launch && <ConnectDialog c={c} launch={launch} onClose={onLaunchDone} />}
    </Page>
  );
}
