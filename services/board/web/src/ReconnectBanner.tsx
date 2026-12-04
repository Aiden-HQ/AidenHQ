// One banner above every board page: enabled connections whose sign-in is owed (never connected, or worked and stopped), with the
// one action that fixes them. What counts is the Connections page's own rule (connections.ts `connect`).
import { useEffect, useState } from "react";
import { api } from "./api";
import { ConnectButton, GoogleButton, connectWord, type Can } from "./Connect";
import { bannerName, connectRows, dedupeNames, type ConnectionsData } from "./connections";
import { useEvents } from "./events";
import { connectable, unconnectedListed, useListed } from "./ListedConnections";
import { Banner } from "./ui";

const words = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export function ReconnectBanner({ can }: { can: Can }) {
  const [conns, setConns] = useState<ConnectionsData | null>(null);
  const [listed, loadListed] = useListed();
  const load = () => void api.connections().then(setConns, () => {});
  useEvents(["connections"], load);
  useEffect(() => {
    load();
    // A sign-in can stop while the page is open: look again once a minute.
    const t = setInterval(() => document.visibilityState === "visible" && (load(), loadListed()), 60_000);
    return () => clearInterval(t);
  }, []);
  const rows = conns ? connectRows(conns, can) : [];
  const forms = listed ? unconnectedListed(listed) : [];
  const names = dedupeNames([...rows.map((x) => bannerName(x.row.name)), ...forms.map((c) => c.label || bannerName(c.name))]);
  if (!names.length) return null;
  const one = names.length === 1;
  const owed = [...rows.map((x) => x.verdict.connect!), ...forms.map((c) => connectWord(connectable(c, listed!.signIns[c.name]).signIn) as "Connect" | "Reconnect")];
  // One connection connects right here; several go to Settings > Connections, which lists what needs you first. Two connections
  // that share a name are still two, so the direct action waits for one owed connection.
  const single = owed.length === 1;
  const lapsed = owed.every((w) => w === "Reconnect");
  const word = owed[0]!;
  const only = rows[0];
  // Slack's tile title ("Slack: read as you") says the bot is separate; alone in the banner, say the same about its own sign-in.
  const slack = one && names[0] === bannerName("slack");
  const action =
    single && only?.row.signIn && can.signIn ? (
      <ConnectButton c={{ id: only.row.signIn.id ?? only.row.name, label: bannerName(only.row.name), signIn: only.row.signIn }} variant="primary" word={word} />
    ) : single && only?.row.google ? (
      <GoogleButton account={new URL(only.verdict.action!.href, location.href).searchParams.get("account") ?? undefined} word={word} variant="primary" />
    ) : single && forms[0] && can.signIn ? (
      <ConnectButton c={connectable(forms[0], listed!.signIns[forms[0].name])} variant="primary" word={word} />
    ) : (
      <a className="btn primary" href="#/settings/connections">{one ? word : "Connections"}</a>
    );
  return (
    <Banner tone="warn" action={action}>
      {slack ? (
        <><strong>{lapsed ? "The Slack sign-in needs reconnecting" : "The Slack sign-in isn't connected yet"}.</strong> Agents can't read Slack as you until you {lapsed ? "reconnect it" : "connect it"}.</>
      ) : one && !lapsed ? (
        <><strong>{words(names)} isn't connected yet.</strong> Agents can't use it until you connect it.</>
      ) : (
        <><strong>{words(names)} {one ? "needs" : "need"} {lapsed ? "reconnecting" : "connecting"}.</strong> Agents can't use {one ? "it" : "them"} until you do.</>
      )}
    </Banner>
  );
}
