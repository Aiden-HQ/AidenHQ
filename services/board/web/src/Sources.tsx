// The Library's Sources: where modules come from. AidenHQ, your own modules and the Library are built in and update with
// AidenHQ; each source you add is held at a commit at least 7 days old and moves only when you review its update.
import { useEffect, useRef, useState } from "react";
import { SignInRequired, api } from "./api";
import { ChangeProgress, IN_FLIGHT, Row, useChanges, useFiled } from "./settings-ui";
import type { MarketplaceRow, SettingChange } from "./types";
import "./settings.css";
import { Button, Dialog, Tag } from "./ui";

type Op = Extract<SettingChange, { kind: "marketplace" }>;

/** The anchor the Modules page's update banner links to: `#/fleet/library?at=sources`. */
export const SOURCES_ID = "library-sources";

export function Sources({ onSignIn }: { onSignIn: () => void }) {
  const [rows, setRows] = useState<MarketplaceRow[] | null>(null);
  const [error, setError] = useState("");
  // Read again when a source change moves (filed, applied): the rows follow what is live.
  const { changes } = useChanges();
  const moved = changes.filter((c) => c.items.some((i) => i.kind === "marketplace")).map((c) => `${c.identifier}:${c.stage}`).join();
  useEffect(() => {
    api.marketplaces().then(
      (r) => (setRows(r.marketplaces), setError("")),
      (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)),
    );
  }, [onSignIn, moved]);
  return (
    <section className="lib-sources" id={SOURCES_ID} aria-labelledby={`${SOURCES_ID}-h`}>
      <h2 id={`${SOURCES_ID}-h`}>Sources</h2>
      <p className="lib-sources-built">AidenHQ, your modules and the Library update with AidenHQ.</p>
      {error ? <p className="fleet-empty">Couldn't load your sources: {error}</p> : rows && rows.length > 0 && <div className="st-rows">{rows.map((m) => <SourceItem key={m.name} m={m} />)}</div>}
      <AddSource />
    </section>
  );
}

function useOp() {
  const { file, toast } = useChanges();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (op: Op, done?: () => void) => {
    setBusy(true);
    setError("");
    try {
      toast(`Filed (${await file([op])}).`);
      done?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, resetError: () => setError("") };
}

const shortDate = (d: string) => (d ? new Date(d).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "an unknown date");

/** The "check a repository, then add it" form (exported for its test). */
export function AddSource() {
  const [repo, setRepo] = useState("");
  // A pin belongs to the repository that was checked: typing clears it, and a late answer for an earlier repository is
  // dropped (a ref holds the live input, which the lookup's closure would otherwise see as it was when it started).
  const typed = useRef("");
  const [pin, setPin] = useState<{ repo: string; sha: string; date: string } | null>(null);
  const [looking, setLooking] = useState(false);
  const { run, busy, error } = useOp();
  const [problem, setProblem] = useState("");
  const ok = /^[\w.-]+\/[\w.-]+$/.test(repo.trim());
  const look = async () => {
    const forRepo = typed.current.trim();
    setLooking(true);
    setProblem("");
    try {
      const found = await api.resolveMarketplace(forRepo);
      if (typed.current.trim() === forRepo) setPin({ repo: forRepo, ...found });
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setLooking(false);
    }
  };
  // Add only a pin made for exactly what the input says now, so its commit is never filed against another repository.
  const pinned = pin && pin.repo === typed.current.trim() && pin.sha ? pin : null;
  // Named after the repository; a name a built-in source holds takes its owner too.
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const [owner = "", base = ""] = repo.trim().split("/");
  const add = () => pinned && void run({ kind: "marketplace", op: "add", name: ["aidenhq", "local", "library"].includes(slug(base)) ? slug(`${owner}-${base}`) : slug(base), source: { source: "github", repo: pinned.repo }, sha: pinned.sha }, () => (setRepo(""), setPin(null)));
  return (
    <form className="br-add" onSubmit={(e) => (e.preventDefault(), ok && (pinned ? add() : void look()))}>
      <input className="br-search" placeholder="github owner/repo" aria-label="Add a source: GitHub repository" value={repo} onChange={(e) => (typed.current = e.target.value, setRepo(e.target.value), setPin(null))} />
      <button className="btn primary" disabled={!ok || busy || looking}>{pinned ? "Add source" : "Check repository"}</button>
      {pinned ? <p className="muted">Found its newest version that is at least 7 days old ({shortDate(pinned.date)}). Reviewed by AI, then needs your tap.</p> : pin ? <p className="muted">No version found for this repository, so there is nothing to add.</p> : <p className="muted">Held at its newest version that is at least 7 days old. Reviewed by AI, then needs your tap.</p>}
      {(problem || error) && <p className="st-error" role="alert">{problem || error}</p>}
    </form>
  );
}

/** The repository ("acme/agents"), with the folder it reads when it isn't the whole repository: two sources may share one repository. */
export const sourceTitle = (m: MarketplaceRow) => `${/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(m.source)?.[1] ?? m.name}${m.path ? `/${m.path}` : ""}`;

function SourceItem({ m }: { m: MarketplaceRow }) {
  const filed = useFiled((c) => c.kind === "marketplace" && c.name === m.name);
  const { run, busy, error, resetError } = useOp();
  const [ask, setAsk] = useState<"update" | "remove" | null>(null);
  const inFlight = Boolean(filed && IN_FLIGHT.includes(filed.stage));
  const title = sourceTitle(m);
  const start = (what: "update" | "remove") => (resetError(), setAsk(what));
  const act = ask === "update" ? () => run({ kind: "marketplace", op: "update", name: m.name, sha: m.latest!.sha }, () => setAsk(null)) : () => run({ kind: "marketplace", op: "remove", name: m.name }, () => setAsk(null));
  return (
    <>
      <Dialog
        open={ask !== null}
        onClose={() => setAsk(null)}
        title={ask === "update" ? `Update ${title}?` : `Remove ${title}?`}
        actions={
          <>
            <Button onClick={() => setAsk(null)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => void act()}>{ask === "update" ? "Update" : "Remove"}</Button>
          </>
        }
      >
        <p>{ask === "update" ? `Every module from it moves to its newest version that is at least 7 days old (${shortDate(m.latest?.date ?? "")}). Reviewed by AI, then needs your tap.` : "Modules installed from it stop being available; remove them first or the change is refused."}</p>
        {error && <p className="st-error" role="alert">{error}</p>}
      </Dialog>
      <Row
        title={title}
        sub={`${m.modules} module${m.modules === 1 ? "" : "s"}`}
        meta={m.newer && m.latest ? <Tag tone="needs">Update available</Tag> : undefined}
        action={
          <>
            {m.newer && m.latest && <button className="btn" disabled={busy || inFlight} onClick={() => start("update")}>Review</button>}
            <button className="btn" disabled={busy || inFlight} onClick={() => start("remove")}>Remove</button>
          </>
        }
        details={
          filed || (error && !ask) ? (
            <>
              {filed && <ChangeProgress f={filed} />}
              {error && !ask && <p className="st-error" role="alert">{error}</p>}
            </>
          ) : undefined
        }
      />
    </>
  );
}
