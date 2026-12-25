import { useState } from "react";
import { appsApi } from "./apps-api";
import { uuid } from "../../kernel-chat";
import { Banner, Button } from "../../ui";
import { toast } from "../../toast";
import { errText } from "../../util.js";

type Run = "app_deploy" | "app_restart" | "app_rollback";
const WORDS: Record<Run, { name: string; doing: string; done: string }> = {
  app_deploy: { name: "Deploy newest", doing: "Deploying", done: "Deployed" },
  app_restart: { name: "Restart", doing: "Restarting", done: "Restarted" },
  app_rollback: { name: "Roll back", doing: "Rolling back", done: "Rolled back" },
};

/**
 * The owner's own hands on an app: deploy its newest commit, restart it, roll it back to its last good image. Each press is one
 * write with its own request id, so a retried click never runs twice.
 */
export function RunControls({ name, onDone }: { name: string; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState<Run | undefined>();
  const [error, setError] = useState("");
  async function run(tool: Run) {
    setBusy(tool);
    setError("");
    try {
      const { failure, building } = await appsApi.run(tool, name, uuid());
      if (failure) setError(failure);
      else toast(building ? `Building ${name}: it deploys by itself once built` : `${WORDS[tool].done} ${name}`);
    } catch (e) {
      setError(errText(e));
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
        <Button size="sm" disabled={!!busy} onClick={() => void run("app_rollback")}>{busy === "app_rollback" ? `${WORDS.app_rollback.doing}…` : WORDS.app_rollback.name}</Button>
      </div>
      {busy && <p className="apps-note" role="status">{WORDS[busy].doing} {name}. It waits for the app to answer healthy, up to a few minutes.</p>}
      {error && <Banner tone="danger">{error}</Banner>}
    </div>
  );
}
