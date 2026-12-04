import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { usePoll } from "./settings-ui";
import { QUERIES, useQuery } from "./queries";
import { Studio, type ThreadProps } from "./Studio";
import type { BuildRow } from "./types";
import { EmptyState, LinkButton } from "./ui";

// A teammate being hired (#/team/hire/<name>): the apps Studio over the Agent Architect's build record (GET /api/teammate-builds).
// Right after Team files the request, the address is the request's identifier (#/team/hire/wor-880): a stand-in at Plan holds the
// thread open until the Architect's record exists, then the address moves to the hire's own name. A request that ends without a
// record (it found an existing teammate, or was cancelled) says so, with the request one tap away.

export function HireStudio({ name, onSignIn, ...thread }: { name: string; onSignIn: () => void } & ThreadProps) {
  const { data, error, reload } = useQuery(QUERIES.teammateBuilds, onSignIn);
  const rosterQ = useQuery(QUERIES.roster, onSignIn);
  const all = data?.builds ?? [];
  const byTask = all.find((b) => b.task.toLowerCase() === name);
  const real = all.find((b) => b.name === name) ?? byTask;
  const asRequest = !real && /^[a-z]+-\d+$/.test(name);
  // Whether the request is still open: a settled one with no record will never build.
  const [open, setOpen] = useState<boolean | undefined>();
  const look = useCallback(() => (asRequest && data ? void api.chat(name.toUpperCase()).then((c) => setOpen(c.open && !c.settled), () => undefined) : undefined), [asRequest, data, name]);
  useEffect(look, [look]);
  // The roster is read again once the hire is live, so "on your team" is the roster's word and not the start of the visit's.
  const live = real?.stage === "live";
  const [checked, setChecked] = useState(false);
  const { reload: reloadRoster } = rosterQ;
  useEffect(() => {
    setChecked(false);
    if (live) void reloadRoster().then(() => setChecked(true), () => setChecked(true));
  }, [live, reloadRoster]);
  usePoll(() => void Promise.all([reload(), look()]), 10_000);
  // The address moves to the hire's name only while this Studio is the page (not under a task or run opened over it).
  useEffect(() => void (byTask && byTask.name !== name && location.hash.replace(/^#\/?/, "") === `team/hire/${name}` && location.replace(`#/team/hire/${byTask.name}`)), [byTask, name]);

  if (data && asRequest && open === false)
    return (
      <main className="studio studio-missing" aria-label={name}>
        <nav className="ui-crumb"><a href="#/team">Team</a> / {name}</nav>
        <EmptyState action={<LinkButton href={`#/t/${name.toUpperCase()}`}>Open the request</LinkButton>}>The Agent Architect finished {name.toUpperCase()} without starting a new teammate. It may have found one you already have.</EmptyState>
      </main>
    );
  const waiting: BuildRow[] = data && asRequest ? [{ name, title: "New teammate", task: name.toUpperCase(), builder: "fleet", stage: "plan", updated_at: Date.now() }] : [];
  const builds = real ? all.map((b) => (b === real ? { ...b, name } : b)) : waiting;
  const here = live ? (checked ? rosterQ.data?.roster.some((a) => a.key === real?.name) : undefined) : undefined;
  return <Studio kind="teammate" name={name} data={data && { apps: [], builds }} error={error} here={here} onSignIn={onSignIn} reload={reload} {...thread} />;
}
