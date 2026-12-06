// One banner above the board's pages (not on the Connections door, whose tiles show it themselves): connections that worked
// and stopped, with the one place that reconnects them. The kernel decides which (`GET /api/connections/banner`).
import { useEvents } from "./events";
import { QUERIES, useQuery } from "./queries";
import { Banner } from "./ui";

const words = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export function ReconnectBanner() {
  const q = useQuery(QUERIES.reconnect);
  useEvents(["connections"], q.reload);
  const names = [...new Set((q.data?.rows ?? []).map((r) => r.name))];
  if (!names.length) return null;
  const one = names.length === 1;
  return (
    <Banner tone="warn" action={<a className="btn" href="#/connections">{one ? "Reconnect" : "Connections"}</a>}>
      <strong>{words(names)} {one ? "needs" : "need"} reconnecting.</strong> Agents can't use {one ? "it" : "them"} until you do.
    </Banner>
  );
}
