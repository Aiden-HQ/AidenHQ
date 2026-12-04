import { usePoll } from "./settings-ui";
import { QUERIES, useQuery } from "./queries";
import { Studio, type ThreadProps } from "./Studio";

// A teammate being hired (#/team/hire/<name>): the apps Studio over the Agent Architect's build record (GET /api/teammate-builds).

export function HireStudio({ name, onSignIn, ...thread }: { name: string; onSignIn: () => void } & ThreadProps) {
  const { data, error, reload } = useQuery(QUERIES.teammateBuilds, onSignIn);
  usePoll(reload, 10_000);
  return <Studio kind="teammate" name={name} data={data && { apps: [], builds: data.builds }} error={error} onSignIn={onSignIn} reload={reload} {...thread} />;
}
