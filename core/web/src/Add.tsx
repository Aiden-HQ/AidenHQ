// Agents › Add (#/agents/add): everything that can be added. Browse (AddBrowse.tsx) has agents, repeating tasks and apps;
// Installed (AddInstalled.tsx, `?view=installed`, `&show=features` for the apps still to set up) has what is here, each row
// with its state and its switch. `?entry=<name>` opens a listing's install dialog, `?setup=<ref>` marks an agent's card.
import { AddBrowse } from "./AddBrowse";
import { AddInstalled } from "./AddInstalled";
import { PageHeader, Page, Tabs } from "./ui";
import "./modules.css";
import "./team.css";

export function AddView({ view, show, entry, setup }: { view?: "installed" | undefined; show?: "features" | undefined; entry?: string | undefined; setup?: string | undefined }) {
  return (
    <Page className="add mods" label="Add">
      <PageHeader title="Add" sub="Agents, repeating tasks and apps." />
      <Tabs label="Add" value={view ?? "browse"} tabs={[["browse", "Browse"], ["installed", "Installed"]]} href={(t) => (t === "installed" ? "#/agents/add?view=installed" : "#/agents/add")} />
      {view === "installed" ? <AddInstalled features={show === "features"} /> : <AddBrowse entry={entry} setup={setup} />}
    </Page>
  );
}
