// Edits a task's own words, its project and the model it runs on: title, description, project and, for an agent's task, the model
// and effort that replace its agent's own (on the provider in use). One Save sends only what the owner changed from the task as it
// was when editing began, so a change made elsewhere meanwhile is never undone by an untouched field. Cancel keeps the task as it was.
import { useEffect, useState } from "react";
import type { IssueView, TaskEdit as Edit } from "./kernel-tasks";
import { SignInRequired } from "./kernel";
import { providerName } from "./kernel-provider";
import { settingsApi } from "./kernel-settings";
import { Button, Field, Input, ModelPicker, Select } from "./ui";
import { useModelCatalog } from "./useModelCatalog";

const EFFORT_OPTIONS: (readonly [string, string])[] = [["", "Agent's effort"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["max", "max"]];
const PROVIDERS = ["openrouter", "chatgpt", "claude"] as const;
const NO_PROJECT = "";

export function TaskEdit({ issue, projects, busy, save, cancel, onSignIn }: { issue: IssueView; projects: { id: string; name: string }[]; busy: boolean; save: (e: Edit) => Promise<boolean>; cancel: () => void; onSignIn: () => void }) {
  const [provider, setProvider] = useState<string | null>(null);
  const agent = issue.assignee !== "me" && issue.assignee !== null;
  useEffect(() => {
    if (agent) void settingsApi.read("core").then((r) => setProvider(String(r.rows.find((x) => x.key === "setting:model_provider")?.value ?? "openrouter")), (e) => e instanceof SignInRequired && onSignIn());
  }, [agent, onSignIn]);
  const [catalog, refreshCatalog] = useModelCatalog(provider);
  // The task as it was when editing began: the form's fields start from it and are compared with it.
  const [orig] = useState(() => ({ title: issue.title, description: issue.description, project: projects.find((p) => p.id === issue.projectId)?.name ?? NO_PROJECT, model: issue.executor?.model ?? "", effort: issue.executor?.effort ?? "", provider: issue.executor?.provider ?? null }));
  const [title, setTitle] = useState(orig.title);
  const [description, setDescription] = useState(orig.description);
  const [project, setProject] = useState(orig.project);
  // A pick made for another provider does not apply here: the form starts empty and a new pick replaces it.
  const foreign = orig.provider !== null && provider !== null && orig.provider !== provider;
  const [model, setModel] = useState(orig.model);
  const [effort, setEffort] = useState(orig.effort);
  useEffect(() => {
    if (foreign) (setModel(""), setEffort(""));
  }, [foreign]);
  const was = foreign ? { model: "", effort: "" } : { model: orig.model, effort: orig.effort };
  const modelChanged = model.trim() !== was.model || effort !== was.effort;
  const same = title.trim() === orig.title && description === orig.description && project === orig.project && !modelChanged;
  // The provider the pick is for: known before a model can be picked, so an override never applies to another provider.
  const scope = PROVIDERS.find((p) => p === provider);
  const submit = () => {
    const picked = { ...(model.trim() ? { model: model.trim() } : {}), ...(effort ? { effort } : {}), ...(scope && (model.trim() || effort) ? { provider: scope } : {}) };
    const edit: Edit = {
      ...(title.trim() !== orig.title ? { title: title.trim() } : {}),
      ...(description !== orig.description ? { description } : {}),
      ...(project !== orig.project ? { project: project === NO_PROJECT ? null : project } : {}),
      ...(agent && modelChanged ? { executor: Object.keys(picked).length ? picked : null } : {}),
    };
    void save(edit).then((ok) => ok && cancel());
  };
  return (
    <form className="tk-edit" onSubmit={(e) => (e.preventDefault(), title.trim() && !same && submit())}>
      <Field label="Title">{(id) => <Input id={id} value={title} maxLength={200} disabled={busy} onChange={(e) => setTitle(e.target.value)} autoFocus />}</Field>
      <Field label="Description">{(id) => <textarea id={id} className="tk-edit-body" rows={6} value={description} maxLength={20000} disabled={busy} onChange={(e) => setDescription(e.target.value)} />}</Field>
      <Field label="Project">
        {(id) => <Select id={id} value={project} options={[[NO_PROJECT, "No project"] as const, ...projects.map((p) => [p.name, p.name] as const)]} onChange={setProject} disabled={busy} />}
      </Field>
      {agent && (
        <Field label="Model for this task" help={scope ? `Instead of ${issue.assigneeName}'s own pick, on ${providerName(scope)}. Leave empty to use it.${foreign ? ` An earlier pick was for ${providerName(orig.provider ?? "")} and does not apply here.` : ""}` : "Reading which provider runs your agents…"}>
          {() => (
            <div className="agp-field">
              <ModelPicker label="Model" value={model} onChange={setModel} catalog={catalog} recommended={[]} none="The agent's own model" onOpen={refreshCatalog} disabled={!scope} />
              <Select aria-label="Effort" value={effort} options={EFFORT_OPTIONS} onChange={setEffort} disabled={!scope} />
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
