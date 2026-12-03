// One banner above every board page: connections that worked and stopped, with the one action that fixes them. What counts is
// the Connections page's own rule (connections.ts `lapsed`), so a connection never set up never shows here.
import { useEffect, useState } from "react";
import { api } from "./api";
import { ConnectButton, GoogleButton, type Can } from "./Connect";
import { displayName, lapsedRows, type ConnectionsData } from "./connections";
import { useEvents } from "./events";
import { connectable, lapsedListed, useListed } from "./ListedConnections";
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
  const rows = conns ? lapsedRows(conns, can) : [];
  const forms = listed ? lapsedListed(listed) : [];
  const names = [...rows.map((x) => displayName(x.row.name)), ...forms.map((c) => c.label || displayName(c.name))];
  if (!names.length) return null;
  const one = names.length === 1;
  // One connection reconnects right here; several go to Settings > Connections, which lists what needs you first.
  const only = rows[0];
  const action =
    one && only?.row.signIn && can.signIn ? (
      <ConnectButton c={{ id: only.row.signIn.id ?? only.row.name, label: displayName(only.row.name), signIn: only.row.signIn }} variant="primary" word="Reconnect" />
    ) : one && only?.row.google ? (
      <GoogleButton account={new URL(only.verdict.action!.href, location.href).searchParams.get("account") ?? undefined} word="Reconnect" variant="primary" />
    ) : one && forms[0] && can.signIn ? (
      <ConnectButton c={connectable(forms[0], listed!.signIns[forms[0].name])} variant="primary" word="Reconnect" />
    ) : (
      <a className="btn primary" href="#/settings/connections">Reconnect</a>
    );
  return (
    <Banner tone="warn" action={action}>
      <strong>{words(names)} {one ? "needs" : "need"} reconnecting.</strong> Agents can't use {one ? "it" : "them"} until you do.
    </Banner>
  );
}
