import { useEffect, useState } from "react";
import { useQuery } from "../../cache";
import { maybeTaskQuery, QUERIES } from "../../queries";
import { APP_QUERIES } from "./hooks";
import { Studio, type ThreadProps } from "./Studio";
import type { BuildRow } from "./data";
import { EmptyState, LinkButton } from "../../ui";

// A teammate being hired (#/agents/m/apps/hire/<name>): the apps Studio over the Agent Architect's build record (GET /api/teammate-builds).
// Right after Team files the request, the address is the request's identifier in lower case (#/agents/m/apps/hire/<identifier>): a stand-in at Plan holds the
// thread open until the Architect's record exists, then the address moves to the hire's own name. A request that ends without a
// record (it found an existing teammate, or was cancelled) says so, with the request one tap away.

/** How long a hire that is live may take to appear on the roster. */
const ADDED_WITHIN = 10 * 60_000;

export function HireStudio({ name, ...thread }: { name: string } & ThreadProps) {
  const { data, error } = useQuery(APP_QUERIES.teammateBuilds);
  const all = data?.builds ?? [];
  const byTask = all.find((b) => b.task.toLowerCase() === name);
  const real = all.find((b) => b.name === name) ?? byTask;
  const asRequest = !real && /^[a-z]+-\d+$/.test(name);
  // Whether the request is still open: a settled one with no record will never build.
  const request = useQuery(maybeTaskQuery(asRequest && data ? name.toUpperCase() : undefined, "")).data;
  const open = request ? request.status === "open" || request.status === "waiting_owner" : undefined;
  // Once the hire is live it is on the roster when the apply that adds it lands. A teammate missing from it counts as removed only some
  // minutes after the record went live (that apply may not have landed yet).
  const live = real?.stage === "live";
  const liveAt = real?.updated_at;
  const roster = useQuery(QUERIES.roster).data;
  const onRoster = live && roster ? roster.roster.some((a) => a.key === real?.name) : undefined;
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    // Absent only once a roster read has landed to say so.
    if (!live || onRoster || !roster) return;
    const t = setTimeout(() => setLate(true), Math.max(0, (liveAt ?? 0) + ADDED_WITHIN - Date.now()));
    return () => clearTimeout(t);
  }, [live, onRoster, !!roster, liveAt, real?.name]);
  const here = onRoster ? true : late ? false : undefined;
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
  return <Studio kind="teammate" name={real?.name ?? name} data={data && { apps: [], builds: real ? all : waiting }} error={error} here={here} {...thread} />;
}
