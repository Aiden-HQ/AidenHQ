// A teammate's first look after Start: while it runs, a progress line (read again on each task event); when it lands, what it found; when it fails,
// Retry (the kernel runs the failed routines again) or Go on without it.
import { useCallback, useState } from "react";
import { useQuery } from "./cache";
import { trialQuery } from "./queries";
import { agentsApi, type TeammateRow } from "./kernel-agents";
import { Bone } from "./Skeleton";
import { Button } from "./ui";
import { errText } from "./util";

export function FirstLook({ row }: { row: TeammateRow }) {
  const q = useQuery(trialQuery(row.ref));
  const trial = q.data ?? null;
  const [failed, setError] = useState("");
  const error = failed || q.error;
  const [without, setWithout] = useState(false);
  const [busy, setBusy] = useState(false);
  const fail = useCallback((e: unknown) => setError(errText(e)), []);
  const look = q.reload;
  const retry = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await agentsApi.retry(row.ref);
      if (!r.retried) setError(`${row.name}'s first look couldn't start again: check that what it reads is still connected.`);
      await look();
    } catch (e) {
      fail(e);
    }
    setBusy(false);
  };
  if (without) return null;
  return (
    <div className="hire-look" role="status">
      {error && <p className="hire-card-note hire-bar-error" role="alert">{error}</p>}
      {(!trial || trial.state === "running") && (
        <>
          <p className="hire-card-note">{row.name} is reading the last week. The first result shows here in about a minute.</p>
          {[0, 1].map((i) => <Bone key={i} h={12} w={`${88 - i * 14}%`} />)}
        </>
      )}
      {trial?.state === "failed" && (
        <>
          <p className="hire-card-note">{row.name}'s first run didn't finish. <a href={`#/agents/t/${row.key}`}>Open {row.name}'s page</a></p>
          <span className="hire-card-actions">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void retry()}>{busy ? "Retrying…" : "Retry"}</Button>
            <Button size="sm" variant="quiet" onClick={() => setWithout(true)}>Go on without it</Button>
          </span>
        </>
      )}
      {trial?.state === "done" &&
        (trial.found.length ? (
          <div role="list" aria-label={`What ${row.name} found`} className="hire-found">
            {trial.found.map((f) => <a key={f.identifier} role="listitem" href={`#/t/${f.identifier}`}>{f.title}</a>)}
          </div>
        ) : (
          <p className="hire-card-note">Nothing to show yet; {row.name} keeps watching. <a href={`#/agents/t/${row.key}`}>Open {row.name}'s page</a></p>
        ))}
    </div>
  );
}
