import { useState } from "react";
import { appsApi } from "./apps-api";
import { Banner, Button } from "../../ui";

type Run = "app_deploy" | "app_restart" | "app_rollback";
const WORDS: Record<Run, { name: string; doing: string; done: string }> = {
  app_deploy: { name: "Deploy newest", doing: "Deploying", done: "Deployed" },
  app_restart: { name: "Restart", doing: "Restarting", done: "Restarted" },
  app_rollback: { name: "Roll back", doing: "Rolling back", done: "Rolled back" },
};

/**
 * The owner's own hands on an app: deploy its newest commit, restart it, roll it back to its last good image. Each press is one
 * write with its own request id, so a retried click never runs twice; a rollback asks once more first.
 */
export function RunControls({ name, toast, onDone }: { name: string; toast: (t: string) => void; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState<Run | undefined>();
  const [sure, setSure] = useState(false);
  const [error, setError] = useState("");
  async function run(tool: Run) {
    setBusy(tool);
    setError("");
    setSure(false);
    try {
      const failure = await appsApi.run(tool, name, crypto.randomUUID());
      if (failure) setError(failure);
      else toast(`${WORDS[tool].done} ${name}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
      void onDone();
    }
  }
  return (
    <div className="apps-run">
      <div className="apps-run-buttons">
        <Button size="sm" disabled={!!busy} onClick={() => void run("app_deploy")}>{busy === "app_deploy" ? `${WORDS.app_deploy.doing}…` : WORDS.app_deploy.name}</Button>
        <Button size="sm" disabled={!!busy} onClick={() => void run("app_restart")}>{busy === "app_restart" ? `${WORDS.app_restart.doing}…` : WORDS.app_restart.name}</Button>
        {sure ? (
          <>
            <Button size="sm" variant="danger" disabled={!!busy} onClick={() => void run("app_rollback")}>Roll back to the last good version</Button>
            <Button size="sm" variant="quiet" onClick={() => setSure(false)}>Cancel</Button>
          </>
        ) : (
          <Button size="sm" disabled={!!busy} onClick={() => setSure(true)}>{busy === "app_rollback" ? `${WORDS.app_rollback.doing}…` : WORDS.app_rollback.name}</Button>
        )}
      </div>
      {busy && <p className="apps-note" role="status">{WORDS[busy].doing} {name}. It waits for the app to answer healthy, up to a few minutes.</p>}
      {error && <Banner tone="danger">{error}</Banner>}
    </div>
  );
}
