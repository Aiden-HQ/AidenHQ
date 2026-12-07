// The Apps platform's Board page (`pages: apps`, in the Agents sidebar): the launcher at #/agents/m/apps, an app's Studio at
// #/agents/m/apps/<name>, and a teammate being hired at #/agents/m/apps/hire/<name>. The Board draws it itself, so the module
// serves no frame; everything it shows comes from the module's tools (apps-api.ts).
import { useMates } from "../../ChatPane";
import { AppsView } from "./Apps";
import { HireStudio } from "./HireStudio";

export function AppsPage({ sub, onSignIn, mobile, go, toast }: { sub?: string; onSignIn: () => void; mobile: boolean; go: (h: string) => void; toast: (t: string) => void }) {
  const mates = useMates(onSignIn);
  const thread = { mobile, mates, go, toast };
  const hire = /^hire\/([a-z0-9-]{1,64})$/.exec(sub ?? "");
  if (hire) return <HireStudio key={hire[1]} name={hire[1]!} onSignIn={onSignIn} {...thread} />;
  const app = /^[a-z0-9-]{1,40}$/.exec(sub ?? "");
  return <AppsView key={app?.[0] ?? ""} {...(app ? { app: app[0] } : {})} onSignIn={onSignIn} {...thread} />;
}
