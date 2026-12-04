import { useEffect } from "react";
import { usePoll } from "./settings-ui";
import { QUERIES, useQuery } from "./queries";
import { Studio, type ThreadProps } from "./Studio";
import type { BuildRow } from "./types";

// A teammate being hired (#/team/hire/<name>): the apps Studio over the Agent Architect's build record (GET /api/teammate-builds).
// Right after Team files the request, the address is the request's identifier (#/team/hire/wor-880): a stand-in at Plan holds the
// thread open until the Architect's record exists, then the address moves to the hire's own name.

export function HireStudio({ name, onSignIn, ...thread }: { name: string; onSignIn: () => void } & ThreadProps) {
  const { data, error, reload } = useQuery(QUERIES.teammateBuilds, onSignIn);
  const roster = useQuery(QUERIES.roster, onSignIn).data?.roster;
  usePoll(reload, 10_000);
  const all = data?.builds ?? [];
  const byTask = all.find((b) => b.task.toLowerCase() === name);
  const real = all.find((b) => b.name === name) ?? byTask;
  useEffect(() => void (byTask && byTask.name !== name && location.replace(`#/team/hire/${byTask.name}`)), [byTask, name]);
  const waiting: BuildRow[] = data && !real && /^[a-z]+-\d+$/.test(name) ? [{ name, title: "New teammate", task: name.toUpperCase(), builder: "fleet", stage: "plan", updated_at: Date.now() }] : [];
  const builds = real ? all.map((b) => (b === real ? { ...b, name } : b)) : waiting;
  return <Studio kind="teammate" name={name} data={data && { apps: [], builds }} error={error} here={roster && roster.some((a) => a.key === real?.name)} onSignIn={onSignIn} reload={reload} {...thread} />;
}
