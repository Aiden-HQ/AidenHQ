import { useCallback, useEffect, useState } from "react";
import { chatApi } from "../../kernel-chat";
import { agentsApi } from "../../kernel-agents";
import { useQuery } from "../../queries";
import { APP_QUERIES, usePoll } from "./hooks";
import { Studio, type ThreadProps } from "./Studio";
import type { BuildRow } from "./data";
import { EmptyState, LinkButton } from "../../ui";

// A teammate being hired (#/agents/m/apps/hire/<name>): the apps Studio over the Agent Architect's build record (GET /api/teammate-builds).
// Right after Team files the request, the address is the request's identifier in lower case (#/agents/m/apps/hire/<identifier>): a stand-in at Plan holds the
// thread open until the Architect's record exists, then the address moves to the hire's own name. A request that ends without a
// record (it found an existing teammate, or was cancelled) says so, with the request one tap away.

/** How long a hire that is live may take to appear on the roster. */
const ADDED_WITHIN = 10 * 60_000;

export function HireStudio({ name, onSignIn, ...thread }: { name: string; onSignIn: () => void } & ThreadProps) {
  const { data, error, reload } = useQuery(APP_QUERIES.teammateBuilds, onSignIn);
  const all = data?.builds ?? [];
  const byTask = all.find((b) => b.task.toLowerCase() === name);
  const real = all.find((b) => b.name === name) ?? byTask;
  const asRequest = !real && /^[a-z]+-\d+$/.test(name);
  // Whether the request is still open: a settled one with no record will never build.
  const [open, setOpen] = useState<boolean | undefined>();
  const look = useCallback(() => (asRequest && data ? void chatApi.thread(name.toUpperCase()).then((t) => setOpen(t.status === "open" || t.status === "waiting_owner"), () => undefined) : undefined), [asRequest, data, name]);
  useEffect(look, [look]);
  // Once the hire is live the roster is read afresh (not the server's cached list) on every poll until the teammate shows. A teammate
  // missing from it counts as removed only some minutes after the record went live (the apply that adds it may not have landed yet).
  const live = real?.stage === "live";
  const [here, setHere] = useState<boolean | undefined>();
  const liveAt = real?.updated_at;
  const checkRoster = useCallback(
    () => (live && here !== true ? void agentsApi.read().then((r) => setHere(r.roster.some((a) => a.key === real?.name) ? true : Date.now() - (liveAt ?? 0) > ADDED_WITHIN ? false : undefined), () => undefined) : undefined),
    [live, here, real?.name, liveAt],
  );
  useEffect(() => setHere(undefined), [real?.name]);
  useEffect(checkRoster, [checkRoster]);
  usePoll(() => void Promise.all([reload(), look(), checkRoster()]), 10_000);
  // The address moves to the hire's name only while this Studio is the page (not under a task or run opened over it); the Studio itself is already on the hire's name.
  useEffect(() => void (byTask && byTask.name !== name && location.hash.replace(/^#\/?/, "") === `agents/m/apps/hire/${name}` && location.replace(`#/agents/m/apps/hire/${byTask.name}`)), [byTask, name]);

  if (data && asRequest && open === false)
    return (
      <main className="studio studio-missing" aria-label={name}>
        <nav className="ui-crumb"><a href="#/agents">Agents</a> / {name}</nav>
        <EmptyState action={<LinkButton href={`#/t/${name.toUpperCase()}`}>Open the request</LinkButton>}>No new teammate shows for {name.toUpperCase()}: the Agent Architect may have found one you already have, or a new one is still being added to the team.</EmptyState>
      </main>
    );
  const waiting: BuildRow[] = data && asRequest ? [{ name, title: "New teammate", task: name.toUpperCase(), builder: "fleet", stage: "plan", updated_at: Date.now() }] : [];
  return <Studio kind="teammate" name={real?.name ?? name} data={data && { apps: [], builds: real ? all : waiting }} error={error} here={here} onSignIn={onSignIn} {...thread} />;
}
