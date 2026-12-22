// A connection's saved copy: each scope its source brings into the shared warehouse, how it stands (up to date, catching up,
// behind, last pass failed, needs you) and, where a restart can help, Resync. What a vendor said is shown as data.
import { useEffect, useState } from "react";
import { HttpStatusError } from "./kernel";
import { connectionsApi, type SourceCoverage, type SourceRow } from "./kernel-connections";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { Button, StatusDot, safeHref } from "./ui";
import { ago, stamp, errText } from "./util";

type Standing = { tone: "ok" | "needs" | "failed" | "busy"; word: string; why: string };

/** One scope in words: what the owner should read first. */
function standingOf(s: SourceRow): Standing {
  const last = s.coveredTo ? `read through ${ago(s.coveredTo)} ago` : "no pass yet";
  // A refused authorisation comes first, whatever else the scope is doing: its action clears the refusal, it does not walk a gap.
  if (s.auth !== null || s.state === "needs_authorization") return { tone: "needs", word: "Needs you", why: s.auth?.message.text ?? "The vendor refused the sign-in." };
  if (s.gap) return { tone: "failed", word: "Gap", why: `A range the vendor no longer lists is missing; resync walks what is left, ${last}.` };
  if (s.state === "retired") return { tone: "needs", word: "Retired", why: `${s.why ?? "The source no longer reads this scope."} Resync reads it again and turns on the saved copy for the connection.` };
  if (s.empty) return { tone: "failed", word: "Empty", why: `Its passes report rows but the warehouse tables hold none; resync re-reads its history and turns on the saved copy, ${last}.` };
  if (s.fails > 0) return { tone: "failed", word: "Last pass failed", why: `${s.error?.text ?? "No reason was given"}; ${last}.` };
  if (s.behind) return { tone: "failed", word: "Behind", why: `It has not run for a while, ${last}.` };
  if (s.state === "starting" || s.state === "history") return { tone: "busy", word: "Catching up", why: "Reading history; new items arrive meanwhile." };
  return { tone: "ok", word: "Up to date", why: last[0]!.toUpperCase() + last.slice(1) + "." };
}

/** Why a saved copy needs the owner, in one plain line; a single failed pass retries by itself and says nothing. */
export function troubleOf(all: SourceRow[]): string | undefined {
  // A scope left out on purpose is not a failure.
  const rows = all.filter((s) => s.state !== "retired");
  if (rows.some((s) => s.auth !== null || s.state === "needs_authorization")) return "Its sign-in was refused, so the saved copy stopped updating.";
  if (rows.some((s) => s.gap)) return "Part of its saved copy is missing.";
  if (rows.some((s) => s.empty)) return "Its saved copy is empty though it reports items.";
  if (rows.some((s) => s.fails >= 3)) return "Its saved copy keeps failing to update.";
  if (rows.some((s) => s.behind)) return "Its saved copy hasn't updated for a while.";
  return undefined;
}

/** What each source last brought in, read again each minute (a pass that ends leaves no event of its own), with the one Resync. */
export function useSources() {
  const q = useQuery(QUERIES.sources);
  useEffect(() => {
    const t = setInterval(() => void q.reload(), 60_000);
    return () => clearInterval(t);
  }, [q.reload]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const resync = async (rows: SourceRow[]) => {
    setError("");
    try {
      for (const s of rows) {
        setBusy(keyOf(s));
        await connectionsApi.resync(s.source, s.account, s.scope);
      }
      await q.reload();
    } catch (e) {
      setError(e instanceof HttpStatusError ? e.body.why : errText(e));
    } finally {
      setBusy(null);
    }
  };
  return { rows: q.data?.sources ?? [], coverage: q.data?.missingCoverage ?? [], busy, error, resync };
}
export type Sources = ReturnType<typeof useSources>;

const keyOf = (s: SourceRow) => JSON.stringify([s.source, s.account, s.scope]);
/** What one press on these rows says: a refused sign-in is tried again, anything else is read again. */
export const resyncWord = (rows: SourceRow[]) => (rows.every((s) => s.auth !== null || s.state === "needs_authorization") ? "Try again" : "Resync");

export function SourceList({ sources, rows, coverage }: { sources: Sources; rows: SourceRow[]; coverage: SourceCoverage[] }) {
  return (
    <>
      {coverage.length > 0 && (
        <ul className="conn-coverage">
          {coverage.map((c) => (
            <li key={`${c.source}\0${c.connection}`}>
              <b>{c.source}</b> {coverageNote(c)}
            </li>
          ))}
        </ul>
      )}
      {rows.length > 0 && (
        <ul className="conn-sources">
          {rows.map((s) => {
            const v = standingOf(s);
            // The recorded start is what was read: an all-history scope shows "all history" only once its baseline from 1970 is recorded.
            const all = s.baselineFrom !== null && Date.parse(s.baselineFrom) === 0;
            const baseline = s.baselineFrom ? (all ? "Baseline: all history." : `Baseline from ${stamp(s.baselineFrom)}.`) : s.historyAll ? "Baseline: all history (start not recorded)." : null;
            return (
              <li key={keyOf(s)}>
                <span className="conn-src-name"><b>{s.source}</b><span>{s.account} · {s.scope}</span></span>
                <StatusDot tone={v.tone}>{v.word}</StatusDot>
                <span className="conn-src-why">{v.why}{baseline && ` ${baseline}`}{s.auth?.url && safeHref(s.auth.url) !== "#" && <> <a href={safeHref(s.auth.url)} target="_blank" rel="noopener noreferrer">Open it</a></>}</span>
                {s.resync && <Button size="sm" disabled={sources.busy === keyOf(s)} onClick={() => void sources.resync([s])}>{sources.busy === keyOf(s) ? "Resyncing…" : resyncWord([s])}</Button>}
              </li>
            );
          })}
        </ul>
      )}
      {sources.error && <p className="gs-error" role="alert">{sources.error}</p>}
    </>
  );
}

/** Why a connected source has nothing in its warehouse tables yet, and how to give it coverage. */
function coverageNote(c: SourceCoverage) {
  const settings = c.settings.map((s) => s.title).join(" / ");
  const link = <a href={`#/agents/modules/${c.module}/settings`}>{c.module} add-on&apos;s settings</a>;
  return c.bulkIngest
    ? <>warehouse ingest has nothing to copy yet: no warehouse scope is listed yet. Check {settings} in the {link}; the source picks up its coverage at the next listing, and resyncing rebuilds the tables at once.</>
    : <>warehouse ingest has nothing to copy yet: no warehouse scope is listed yet. Check {settings} in the {link} and turn on Keep a saved copy; the source picks it up at the next listing, and resyncing rebuilds the tables at once.</>;
}
