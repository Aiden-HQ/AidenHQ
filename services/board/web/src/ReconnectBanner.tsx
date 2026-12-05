// One banner above every board page: connections that worked and stopped (expired or failing), with the one action that reconnects
// them. What counts is the Connections page's own rule (connections.ts `connect` is Reconnect); never connected is not a lapse.
import { useEffect, useState } from "react";
import { api } from "./api";
import { ConnectButton, GoogleButton, type Can } from "./Connect";
import { bannerName, connectRows, dedupeNames, type ConnectionsData } from "./connections";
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
  const rows = conns ? connectRows(conns, can) : [];
  const forms = listed ? lapsedListed(listed) : [];
  const names = dedupeNames([...rows.map((x) => bannerName(x.row.name)), ...forms.map((c) => c.label || bannerName(c.name))]);
  if (!names.length) return null;
  const one = names.length === 1;
  // Every row here worked and stopped, so the action is Reconnect throughout. Two connections that share a name are still two, so
  // the direct action waits for one owed connection; several go to Settings > Connections, which lists what needs you first.
  const single = rows.length + forms.length === 1;
  const only = rows[0];
  // The Google account's own client decides whether its reconnect returns to the board or is pasted back (as on Settings > Connections).
  const googleAccount = only ? new URL(only.verdict.action!.href, location.href).searchParams.get("account") : null;
  // Slack's tile title ("Slack: read as you") says the bot is separate; alone in the banner, say the same about its own sign-in.
  const slack = one && names[0] === bannerName("slack");
  const action =
    single && only?.row.signIn && can.signIn ? (
      <ConnectButton c={{ id: only.row.signIn.id ?? only.row.name, label: bannerName(only.row.name), signIn: only.row.signIn }} variant="primary" word="Reconnect" />
    ) : single && only?.row.google ? (
      <GoogleButton account={googleAccount ?? undefined} web={only.row.google?.web} accountVia={googleAccount ? only.row.google?.clients?.[googleAccount] : undefined} word="Reconnect" variant="primary" />
    ) : single && forms[0] && can.signIn ? (
      <ConnectButton c={connectable(forms[0], listed!.signIns[forms[0].name])} variant="primary" word="Reconnect" />
    ) : (
      <a className="btn primary" href="#/settings/connections">{one ? "Reconnect" : "Connections"}</a>
    );
  return (
    <Banner tone="warn" action={action}>
      {slack ? (
        <><strong>The Slack sign-in needs reconnecting</strong>. Agents can't read Slack as you until you reconnect it.</>
      ) : (
        <><strong>{words(names)} {one ? "needs" : "need"} reconnecting.</strong> Agents can't use {one ? "it" : "them"} until you do.</>
      )}
    </Banner>
  );
}
