// A page that is one cached read: the header always, then its skeleton while the read loads, "Couldn't load …" with Try again when it
// failed, and `children(data)` once it landed. Modules, Library and Scheduled share it.
import type { ReactNode } from "react";
import type { Cached } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { Banner, EmptyState, Page } from "./ui";

export function QueryPage<T>({ q, what, label, className, header, skeleton, children }: { q: Cached<T>; what: string; label: string; className?: string; header: ReactNode; skeleton?: ReactNode; children: (data: T) => ReactNode }) {
  return (
    <Page className={className} label={label}>
      {header}
      {q.data === undefined ? (
        q.error ? <EmptyState action={<button className="btn" onClick={() => void q.reload()}>Try again</button>}><strong>Couldn't load {what}.</strong> {q.error}</EmptyState> : (skeleton ?? <SkeletonLines lines={6} />)
      ) : (
        <>
          {q.error && <Banner tone="warn" action={<button className="btn" onClick={() => void q.reload()}>Try again</button>}>Couldn't refresh {what}: {q.error}. What shows may be out of date.</Banner>}
          {children(q.data)}
        </>
      )}
    </Page>
  );
}
