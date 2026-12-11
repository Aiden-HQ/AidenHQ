// Settings' building blocks, shared by every page: the page header, grouped rows, and the
// read of one scope's rows with its history (`useSettingsRead`). A change is saved by SettingsCard (draft, receipt, Undo).
import { useEffect, type ReactNode } from "react";
import { useQuery } from "./cache";
import { settingsQuery } from "./queries";
import { PageHeader } from "./ui";

export function Page({ title, sub, children, tools }: { title: string; sub?: ReactNode; children: ReactNode; tools?: ReactNode }) {
  return (
    <main className="st-page">
      <PageHeader title={title} sub={sub} actions={tools} />
      {children}
    </main>
  );
}

/** A titled group of rows: the heading says what they share, the count how many. */
export function Group({ title, count, hint, children, tone }: { title?: ReactNode; count?: number; hint?: ReactNode; children: ReactNode; tone?: "needs" }) {
  return (
    <section className={`st-group${tone ? ` st-group-${tone}` : ""}`}>
      {(title || hint) && (
        <header className="st-group-head">
          {title && <h2>{title}</h2>}
          {count !== undefined && <span className="st-count">{count}</span>}
          {hint && <span className="st-group-hint">{hint}</span>}
        </header>
      )}
      <div className="st-rows">{children}</div>
    </section>
  );
}

/** Polls `run` every `ms` while the page is visible. */
function usePoll(run: () => void, ms: number) {
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && run(), ms);
    return () => clearInterval(t);
  }, [run, ms]);
}

/** What `useSettingsRead` returns: the page reads once and hands it to its cards. */
export type SettingsHook = ReturnType<typeof useSettingsRead>;

/**
 * One scope's rows (`core`, or a module) and its recent revisions. It follows the `settings` event, and every 4 s while a
 * host-applied row is still applying. A refetch only replaces `data`: a card's draft and the bases it was made on stay.
 */
export function useSettingsRead(scope: string) {
  const { data = null, error, reload } = useQuery(settingsQuery(scope));
  // Polled until the host settles: a host apply emits no settings event when it lands.
  const applying = data?.rows.some((r) => r.host === "pending" || r.host === "waiting_updater") ?? false;
  usePoll(() => applying && void reload(), 4_000);
  return { data, error, reload };
}
