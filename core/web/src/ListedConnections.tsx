// An owner-added connection's own sections in its detail: the tools (which are on, how each is treated), who uses it, Review
// every call and Remove. Its data and routes come with Board API PR F: until then the layout shows with nothing to change,
// and each action says "Coming with the next update".
// TODO(board-api F): load the connection's tools, grants and review_all from the route; wire Refresh tools, Save changes
// and Remove (kernel-listed.ts), and drop the notice.
import { COMING } from "./kernel-listed";
import { ToolsEditor, WhoUses } from "./ListedParts";
import { Button, Switch } from "./ui";
import "./listed-connections.css";

export function ListedPanel({ title }: { title: string }) {
  return (
    <div className="lc-dialog">
      <section className="lc-step">
        <h3>Tools</h3>
        <ToolsEditor tools={[]} onChange={() => {}} disabled />
        <p className="lc-muted">Which of {title}'s tools are on, and how each is treated, shows here. {COMING}.</p>
        <Button disabled>Refresh tools</Button>
      </section>
      <section className="lc-step">
        <h3>Who uses it</h3>
        <WhoUses agents={[]} grants={{}} onChange={() => {}} destructive={[]} disabled canWrite />
      </section>
      <label className="lc-switch">
        <Switch on={false} disabled onChange={() => {}} label="Review every call" />
        <span><b>Review every call</b></span>
      </label>
      <p className="lc-muted">{COMING}: saving these changes, and Remove.</p>
    </div>
  );
}
