// The kernel's Paperclip plugin (services/paperclip-events): task events reach the kernel's wake inbox and its `post` action lets the kernel write as an agent (kernel/src/outcomes.ts). Reinstalled when its directory content changes, it errored or is absent: GET /api/plugins reports only the manifest version, and post.js has changed without a bump.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dirHash } from "./dir-hash.ts";
import { mapLimit } from "./modules.ts";
import type { Api } from "./record-agent.ts";

const PLUGIN_PATH = "/opt/aidenhq-events";
const PLUGIN_KEY = "aidenhq.events";

/** The plugin's version: manifest.js and package.json must agree (setup keys the record on it). The manifest is read as text, never imported: its code runs inside Paperclip. */
export function pluginVersion(pluginDir: string) {
  const version = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")).version;
  const at = /\bversion:\s*["'`]([^"'`]*)["'`]/.exec(readFileSync(join(pluginDir, "manifest.js"), "utf8"))?.[1];
  if (at !== version) throw new Error(`${join(pluginDir, "manifest.js")} says version ${JSON.stringify(at)} but package.json says ${JSON.stringify(version)}: keep them equal`);
  return version as string;
}

/** Installs the plugin unless Paperclip has it at `version` without error and with the directory hash `stateFile` records (kept across applies; Paperclip can't report it; its directory may not exist yet). */
export async function ensureEventsPlugin({ api, step, pluginDir, stateFile, skipIfLocked }: { api: Api; step: (msg: string) => void; pluginDir: string; stateFile: string; skipIfLocked?: () => boolean }) {
  if (skipIfLocked?.()) {
    step("Skipped the Paperclip plugin check: an apply holds the host lock");
    return;
  }
  const version = pluginVersion(pluginDir);
  const hash = dirHash(pluginDir);
  const installed = existsSync(stateFile) ? readFileSync(stateFile, "utf8").trim() : "";
  const plugins = (await api("GET", "/api/plugins")).json;
  const mine = (Array.isArray(plugins) ? plugins : plugins.plugins ?? []).find((p: { pluginKey: string }) => p.pluginKey === PLUGIN_KEY);
  if (mine && mine.version === version && mine.status !== "error" && installed === hash) return;
  // A caller racing an apply (the kernel's periodic pass) probes again here: an apply that started during the read holds setup's own install.
  if (skipIfLocked?.()) {
    step("Skipped reinstalling the kernel's Paperclip plugin: an apply holds the host lock");
    return;
  }
  // Dropped before Paperclip is touched: a reinstall that dies midway leaves no stamp to trust, so the next setup installs.
  rmSync(stateFile, { force: true });
  if (mine) await api("DELETE", `/api/plugins/${mine.id}`);
  await api("POST", "/api/plugins/install", { packageName: PLUGIN_PATH, isLocalPath: true });
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, hash);
  step(`Installed the kernel's Paperclip plugin ${version} (${hash.slice(0, 12)})`);
}

/** One Paperclip key per agent at <secrets>/paperclip-agents/<agentId> (0400, kernel only): kept while it still answers as that agent, minted otherwise; a removed agent's file is deleted. */
export async function ensureAgentKeys({ api, agents, secretsDir, baseUrl, step }: { api: Api; agents: Record<string, { id: string }>; secretsDir: string; baseUrl: string; step: (msg: string) => void }) {
  const dir = join(secretsDir, "paperclip-agents");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ids = new Set(Object.values(agents).map((a) => a.id));
  for (const f of readdirSync(dir)) if (!ids.has(f)) rmSync(join(dir, f), { force: true });
  await mapLimit(Object.entries(agents), 8, async ([key, a]: [string, { id: string }]) => {
    const file = join(dir, a.id);
    const existing = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    if (existing) {
      const res = await fetch(new URL("/api/agents/me", baseUrl), { headers: { authorization: `Bearer ${existing}` } });
      if (res.ok && (await res.json()).id === a.id) return;
    }
    const { json } = await api("POST", `/api/agents/${a.id}/keys`, { name: "aidenhq-kernel" });
    rmSync(file, { force: true });
    writeFileSync(file, json.token, { mode: 0o400 });
    step(`Minted the kernel's Paperclip key for ${key}`);
  });
}

