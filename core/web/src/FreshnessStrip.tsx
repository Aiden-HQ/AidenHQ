// The one strip that says a page may be out of date: a read that failed to refresh (the page keeps what it last read), or live updates
// that stopped arriving while a read has grown old. Quiet otherwise. It replaces each page's own "Offline" line.
import { useEffect, useState, useSyncExternalStore } from "react";
import { useFrameHealth } from "./cache";
import { live, refetchMounted } from "./events";
import { reconnecting } from "./kernel";
import { agoLabel } from "./util";

const OLD_MS = 60_000;

export function FreshnessStrip() {
  const h = useFrameHealth();
  const waiting = useSyncExternalStore(reconnecting.subscribe, reconnecting.get);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  if (waiting) return <div className="fresh" role="status"><span>Reconnecting…</span></div>;
  if (h.failedSince !== null) {
    return (
      <div className="fresh warn" role="status">
        <span>Couldn't refresh. Showing what was read {agoLabel(new Date(h.failedSince).toISOString(), now)}.</span>
        <button type="button" className="btn" onClick={() => refetchMounted()}>Try again</button>
      </div>
    );
  }
  if (h.oldest !== null && now - h.oldest > OLD_MS && !live()) {
    return (
      <div className="fresh" role="status">
        <span>Live updates paused. Updated {agoLabel(new Date(h.oldest).toISOString(), now)}.</span>
        <button type="button" className="btn" onClick={() => refetchMounted()}>Refresh</button>
      </div>
    );
  }
  return null;
}
