// Agents › Add (#/agents/add): everything that can join the team. Browse (AddBrowse.tsx) has teammates, add-ons and recipes;
// Installed (AddInstalled.tsx, `?view=installed`, `&show=features` for the features still to set up) has what is here, each row
// with its state and its switch. `?entry=<name>` opens an add-on's install dialog, `?setup=<ref>` marks a teammate's card.
import { AddBrowse } from "./AddBrowse";
import { AddInstalled } from "./AddInstalled";
import { PageHeader, Page, Tabs } from "./ui";
import "./modules.css";
import "./team.css";

export function AddView({ view, show, entry, setup }: { view?: "installed" | undefined; show?: "features" | undefined; entry?: string | undefined; setup?: string | undefined }) {
  return (
    <Page className="add mods" label="Add to your team">
      <PageHeader title="Add to your team" sub="New teammates and add-ons." />
      <Tabs label="Add to your team" value={view ?? "browse"} tabs={[["browse", "Browse"], ["installed", "Installed"]]} href={(t) => (t === "installed" ? "#/agents/add?view=installed" : "#/agents/add")} />
      {view === "installed" ? <AddInstalled features={show === "features"} /> : <AddBrowse entry={entry} setup={setup} />}
    </Page>
  );
}
