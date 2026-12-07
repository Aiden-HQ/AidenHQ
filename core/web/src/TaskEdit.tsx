// Edits a task's own words and the model it runs on: title, description and, for an agent's task, the model and effort that
// replace its agent's own. One Save; Cancel keeps the task as it was.
import { useEffect, useState } from "react";
import type { IssueView, TaskEdit as Edit } from "./kernel-tasks";
import { SignInRequired } from "./kernel";
import { providerName } from "./kernel-provider";
import { settingsApi } from "./kernel-settings";
import { Button, Field, Input, ModelPicker, Select } from "./ui";
import { useModelCatalog } from "./useModelCatalog";

const EFFORT_OPTIONS: (readonly [string, string])[] = [["", "Agent's effort"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["max", "max"]];

export function TaskEdit({ issue, busy, save, cancel, onSignIn }: { issue: IssueView; busy: boolean; save: (e: Edit) => Promise<boolean>; cancel: () => void; onSignIn: () => void }) {
  const [title, setTitle] = useState(issue.title);
  const [description, setDescription] = useState(issue.description);
  const [model, setModel] = useState(issue.executor?.model ?? "");
  const [effort, setEffort] = useState(issue.executor?.effort ?? "");
  const [provider, setProvider] = useState<string | null>(null);
  const agent = issue.assignee !== "me" && issue.assignee !== null;
  useEffect(() => {
    if (agent) void settingsApi.read("core").then((r) => setProvider(String(r.rows.find((x) => x.key === "setting:model_provider")?.value ?? "openrouter")), (e) => e instanceof SignInRequired && onSignIn());
  }, [agent, onSignIn]);
  const [catalog, refreshCatalog] = useModelCatalog(provider);
  const same = title.trim() === issue.title && description === issue.description && model.trim() === (issue.executor?.model ?? "") && effort === (issue.executor?.effort ?? "");
  const submit = () => {
    const picked = { ...(model.trim() ? { model: model.trim() } : {}), ...(effort ? { effort } : {}) };
    const edit: Edit = {
      ...(title.trim() !== issue.title ? { title: title.trim() } : {}),
      ...(description !== issue.description ? { description } : {}),
      ...(agent && (model.trim() !== (issue.executor?.model ?? "") || effort !== (issue.executor?.effort ?? "")) ? { executor: Object.keys(picked).length ? picked : null } : {}),
    };
    void save(edit).then((ok) => ok && cancel());
  };
  return (
    <form className="tk-edit" onSubmit={(e) => (e.preventDefault(), title.trim() && !same && submit())}>
      <Field label="Title">{(id) => <Input id={id} value={title} maxLength={200} disabled={busy} onChange={(e) => setTitle(e.target.value)} autoFocus />}</Field>
      <Field label="Description">{(id) => <textarea id={id} className="tk-edit-body" rows={6} value={description} maxLength={20000} disabled={busy} onChange={(e) => setDescription(e.target.value)} />}</Field>
      {agent && (
        <Field label="Model for this task" help={provider ? `Instead of ${issue.assigneeName}'s own pick, on ${providerName(provider)}. Leave empty to use it.` : undefined}>
          {() => (
            <div className="agp-field">
              <ModelPicker label="Model" value={model} onChange={setModel} catalog={catalog} recommended={[]} none="The agent's own model" onOpen={refreshCatalog} />
              <Select aria-label="Effort" value={effort} options={EFFORT_OPTIONS} onChange={setEffort} />
            </div>
          )}
        </Field>
      )}
      <div className="tk-acts">
        <Button variant="primary" type="submit" disabled={busy || !title.trim() || same}>Save</Button>
        <Button type="button" onClick={cancel}>Cancel</Button>
      </div>
    </form>
  );
}
