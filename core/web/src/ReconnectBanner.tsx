// One banner above the board's pages (not on the Connections door, whose tiles show it themselves): connections that worked
// and stopped, with the one place that reconnects them. The kernel decides which (`GET /api/connections/banner`).
import { ConnectButton } from "./Connect";
import { canSignIn } from "./connection-groups";
import { useEvents } from "./events";
import { QUERIES, useQuery } from "./queries";
import { Banner } from "./ui";

const words = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** With exactly one lapsed connection the banner itself reconnects it; any other (or one that isn't a sign-in) goes to the Connections door. */
function Reconnect({ connection }: { connection: string }) {
  const tiles = useQuery(QUERIES.connections);
  const tile = [...(tiles.data?.tiles ?? []), ...(tiles.data?.added ?? [])].find((t) => t.name === connection);
  if (tile && canSignIn(tile)) return <ConnectButton c={{ id: tile.name, label: tile.title, module: tile.module, signin: tile.signin }} word="Reconnect" />;
  return <a className="btn" href="#/connections">Reconnect</a>;
}

export function ReconnectBanner() {
  const q = useQuery(QUERIES.reconnect);
  useEvents(["connections"], q.reload);
  const rows = q.data?.rows ?? [];
  const names = [...new Set(rows.map((r) => r.name))];
  if (!names.length) return null;
  const one = names.length === 1;
  return (
    <Banner tone="warn" action={one && rows[0] ? <Reconnect connection={rows[0].connection} /> : <a className="btn" href="#/connections">Connections</a>}>
      <strong>{words(names)} {one ? "needs" : "need"} reconnecting.</strong> Agents can't use {one ? "it" : "them"} until you do.
    </Banner>
  );
}
