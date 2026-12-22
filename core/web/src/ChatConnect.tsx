// What a chat shows of a connect request (`IssueView.connect`): the Connect card while nothing is connected, the line that says
// it connected, a failed mail read, the daily brief's next run, and the answer's messages as rows. The kernel holds the request
// and resumes the chat; nothing here decides that anything continues.
import { useState, type ReactNode } from "react";
import { ConnectButton } from "./Connect";
import { tasksApi } from "./kernel-tasks";
import type { Thread } from "./kernel-chat";
import { Logo } from "./Logo";
import { Markdown } from "./markdown";
import { QUERIES, chatsQuery } from "./queries";
import { useQuery } from "./cache";
import { Button, LinkButton } from "./ui";
import { clockTime, errText } from "./util";
import { toast } from "./toast";
import "./connections.css";
import "./chat-connect.css";

type ChatConnectView = NonNullable<Thread["connect"]>;
type Option = ChatConnectView["options"][number];

/** What a failed sign-in means and what fixes it, by the vendor's own error code. `step`: the setup step (`{#id}`) that holds the fix. */
const causeOf = (module: string, label: string, why: string): { text: string; step?: string } => {
  if (/invalid_client|redirect_uri|unauthorized_client/i.test(why)) return { text: `The app's details don't match what ${label} has. Check them, then try again.`, step: "client" };
  if (/admin|consent_required|AADSTS65001|AADSTS90094/i.test(why)) return { text: "Your organisation needs an admin to allow this first. Ask them, then try again." };
  if (/access_denied|denied|blocked|org_internal/i.test(why))
    return module === "google"
      ? { text: "Access wasn't allowed. If Google blocked it, add your address as a test user and publish your app, then try again.", step: "audience" }
      : { text: "Access wasn't allowed. If your organisation asked for an admin's approval, get it, then try again." };
  return { text: "The sign-in didn't finish. Try again." };
};

export function ConnectCard({ view, task, agentKey, reload }: { view: ChatConnectView; task: string; agentKey: string; reload: () => unknown }) {
  const tiles = useQuery(QUERIES.connections);
  const chats = useQuery(chatsQuery(agentKey));
  const [cancelled, setCancelled] = useState(false);
  // The connection whose requirements are being read before leaving for it.
  const [picked, setPicked] = useState<string | null>(null);
  if (!view.options.length) return null;
  const chat = `#/agents/t/${agentKey}${chats.data?.current === task ? "" : `/c/${task}`}`;
  const tileOf = (o: Option) => tiles.data?.tiles.find((t) => t.name === o.connection);
  // The press that opens the sign-in: the dialog closing without a connection says so, after a fresh read.
  const closed = () => void Promise.resolve(reload()).then(() => setCancelled(true));
  const setupHref = (o: Option, step?: string) => `#/connections/setup/${o.module}?${step ? `step=${step}&` : ""}return=${encodeURIComponent(chat)}`;

  const action = (o: Option, primary: boolean, word?: string, confirmed = false): ReactNode => {
    const tile = tileOf(o);
    const setup = o.setup === "needed";
    const text = word ?? `${setup ? "Set up" : "Connect"} ${o.label}`;
    const variant = primary ? ("primary" as const) : undefined;
    const face = <><Logo name={o.label} logo={`logos:${o.module}-icon`} />{text}</>;
    if (!tile) return <Button key={o.connection} disabled>{face}</Button>;
    if (o.before && !confirmed)
      return <Button key={o.connection} variant={variant} onClick={() => setPicked(o.connection)}>{face}</Button>;
    if (setup) return <LinkButton key={o.connection} variant={variant} href={setupHref(o)}>{face}</LinkButton>;
    if (!tile.signin) return <LinkButton key={o.connection} variant={variant} href="#/connections">{face}</LinkButton>;
    return <ConnectButton key={o.connection} variant={variant} word={face} onClose={closed} c={{ id: o.connection, label: o.label, module: tile.module, signin: tile.signin, want: o.groups, returnTo: `/${chat}${chat.includes("?") ? "&" : "?"}signin=back`, ...(o.account ? { account: o.account } : {}) }} />;
  };

  const card = (title: string, body: ReactNode, actions: ReactNode, tone?: "bad", details?: string) => (
    <section className={`connect-card${tone ? ` ${tone}` : ""}`} aria-label={title} role={tone ? "alert" : undefined}>
      <h3>{title}</h3>
      <p>{body}</p>
      <div className="connect-actions">{actions}</div>
      {details && (
        <details>
          <summary>Technical details</summary>
          <p className="connect-why">{details}</p>
        </details>
      )}
    </section>
  );

  if (tiles.error && !tiles.data) return card("Couldn't load the connections", tiles.error, <Button onClick={() => void tiles.reload()}>Try again</Button>, "bad");

  const others = (o: Option, word: (x: Option) => string) => view.options.filter((x) => x.connection !== o.connection).map((x) => action(x, false, word(x)));

  // A connection with something to know first, once chosen: over another one's failure, but its own failure or missing access
  // shows its recovery instead.
  const lone = view.options.length === 1 && view.options[0]!.before ? view.options[0]!.connection : null;
  const one = view.options.find((o) => o.connection === (picked ?? lone) && o.state === "open" && view.failed?.connection !== o.connection);
  if (one?.before)
    return card(
      `Before you go to ${one.label}`,
      one.before,
      <>
        {action(one, true, undefined, true)}
        {view.options.filter((x) => x.connection !== one.connection).map((x) => <Button key={x.connection} onClick={() => setPicked(x.before ? x.connection : null)}>Use {x.label} instead</Button>)}
      </>,
    );

  const noAccess = view.options.find((o) => o.state === "no_access");
  if (noAccess) {
    const account = tileOf(noAccess)?.title ?? noAccess.label;
    return card(
      `${account} is connected, but not ${view.mail ? "your mail" : "with the access this needs"}`,
      `${view.mail ? "Mail wasn't" : "It wasn't"} ticked when you allowed access. Tick it when ${account} asks again.`,
      <>{action(noAccess, true, view.mail ? "Allow mail access" : "Allow access", true)}{others(noAccess, (x) => `Use ${x.label} instead`)}</>,
    );
  }

  const failed = view.failed && view.options.find((o) => o.connection === view.failed!.connection);
  if (failed) {
    const cause = causeOf(failed.module, failed.label, view.failed!.why.text);
    const fix = cause.step && failed.setup !== "none" ? <LinkButton variant="primary" href={setupHref(failed, cause.step)}>Fix it and try again</LinkButton> : action(failed, true, "Try again", true);
    return card(`${failed.label} isn't connected yet`, cause.text, <>{fix}{others(failed, (x) => `Use ${x.label} instead`)}</>, "bad", view.failed!.why.text);
  }

  const setup = view.options.some((o) => o.setup === "needed");
  return card(
    view.mail ? "Connect your mail" : `Connect ${view.options.map((o) => o.label).join(" or ")}`,
    <>
      {cancelled && <span role="status">The sign-in was closed before it finished. Nothing was connected. </span>}
      {setup ? "The first time is a guided setup. You come back to this chat." : "You sign in on their page and come back to this chat."}
    </>,
    view.options.map((o) => action(o, view.options.length === 1)),
  );
}

export const ConnectedLine = ({ label }: { label: string }) => (
  <p className="connect-done" role="status">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12l5 5 9-10" /></svg>
    {label} connected, carrying on
  </p>
);

export function ReadFailed({ task, reload }: { task: string; reload: () => unknown }) {
  const [busy, setBusy] = useState(false);
  const again = async () => {
    setBusy(true);
    try {
      await tasksApi.comment(task, "Try reading my mail again.");
      await reload();
    } catch (e) {
      toast(`Couldn't send that: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="connect-card bad" role="alert">
      <h3>Couldn't read your mail</h3>
      <p>Your mail is still connected.</p>
      <div className="connect-actions"><Button variant="primary" disabled={busy} onClick={() => void again()}>Try again</Button></div>
    </section>
  );
}

const dayOf = (at: Date) => {
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  return days === 0 ? "today" : days === 1 ? "tomorrow" : `on ${at.toLocaleDateString(undefined, { weekday: "long" })}`;
};

/** When the next daily brief comes, once, under the first answer. */
export const BriefLine = ({ nextAt }: { nextAt: string | null }) => (
  <p className="connect-brief">
    {nextAt === null ? "Your morning brief is paused, so there is no next one. " : `Next brief ${dayOf(new Date(nextAt))} at ${clockTime(nextAt)}. `}
    <a href="#/tasks/scheduled">{nextAt === null ? "Turn it back on" : "Change"}</a>
  </p>
);

// The row the reply-look reference writes. A link is drawn as "Open in …" only when it goes to that mail's own host: the words
// come from mail, which anyone can send.
const ROW = /^\s*[-*]\s+\*\*(.+?)\*\*\s*:?\s*(.*?)\s*\[Open in (Gmail|Outlook)\]\((https:\/\/\S+)\)\s*\.?\s*$/;
const HOSTS: Record<string, string[]> = { Gmail: ["mail.google.com"], Outlook: ["outlook.office.com", "outlook.office365.com", "outlook.live.com"] };
type Row = { name: string; reason: string; app: string; href: string };
const rowOf = (line: string): Row | undefined => {
  const [, name, reason, app, href] = ROW.exec(line) ?? [];
  if (!name || reason === undefined || !app || !href || !URL.canParse(href) || !HOSTS[app]?.includes(new URL(href).hostname)) return undefined;
  return { name, reason: reason.charAt(0).toUpperCase() + reason.slice(1), app, href };
};
const initials = (name: string) => {
  const words = name.split(/\s+/).filter(Boolean);
  return words.length > 1 ? `${words[0]![0]}${words.at(-1)![0]}`.toUpperCase() : name.slice(0, 2);
};

/** An agent's reply: its list of messages that need an answer as rows, everything else as Markdown. */
export function Reply({ text, prefix }: { text: string; prefix: string }) {
  const lines = text.split("\n");
  const from = lines.findIndex(rowOf);
  if (from < 0) return <Markdown text={text} prefix={prefix} className="md" />;
  const rows: Row[] = [];
  let to = from;
  for (let r = rowOf(lines[to]!); r; r = rowOf(lines[++to] ?? "")) rows.push(r);
  const before = lines.slice(0, from).join("\n").trim();
  const after = lines.slice(to).join("\n").trim();
  return (
    <>
      {before && <Markdown text={before} prefix={prefix} className="md" />}
      <ul className="reply-rows">
        {rows.map((r) => (
          <li key={r.href}>
            <span className="reply-face" aria-hidden>{initials(r.name)}</span>
            <span className="reply-who"><b>{r.name}</b><span>{r.reason}</span></span>
            <a href={r.href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${r.name}'s message in ${r.app}`}>Open in {r.app}</a>
          </li>
        ))}
      </ul>
      {after && <Markdown text={after} prefix={prefix} className="md" />}
    </>
  );
}
