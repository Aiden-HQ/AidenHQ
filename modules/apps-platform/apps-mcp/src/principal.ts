// An app that calls connections (registry `calls:`) runs as its own principal (kernel/src/app-principal.ts): the kernel mints its
// credential on each deploy (the one before stops working) and apps-mcp writes it into the app's vault dir, mounted at
// /run/secrets/AIDENHQ_APP_TOKEN. Written in place, never renamed: a running container's bind mount keeps the file it opened, so a
// container compose doesn't recreate still reads the new token. A preview runs unmerged code: it never gets one.
import { mkdirSync, writeFileSync } from "node:fs";
import type { App } from "./registry.js";

export const APP_TOKEN = "AIDENHQ_APP_TOKEN";
/** The apps' network: the kernel's apps listener is its only reachable address (ops/units/aidenhq-apps-tools-net.service). */
export const APPS_TOOLS_NET = "aidenhq-apps-tools";
/** On Kubernetes the apps listener is the kernel Service's port of that name (deploy/helm/aidenhq/templates/kernel.yaml). */
export const APPS_TOOLS_PORT = "3133";
export const callsConnections = (app: App): boolean => !app.preview && Object.keys(app.calls ?? {}).length > 0;

/** POST /v1/app-principal/issue on the kernel with this module's own token; the token lands in <secretsDir>/<app>/AIDENHQ_APP_TOKEN. */
export function appCredential(kernelUrl: string, key: string, secretsDir: string, fetchImpl: typeof fetch = fetch) {
  return async (app: App): Promise<void> => {
    if (!callsConnections(app)) return;
    const r = await fetchImpl(`${kernelUrl}/v1/app-principal/issue`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ app: app.name }), signal: AbortSignal.timeout(15_000) });
    const text = await r.text();
    if (!r.ok) throw new Error(`the kernel refused ${app.name}'s credential (${r.status}): ${text.slice(0, 300)}`);
    const token = String((JSON.parse(text) as { token?: unknown }).token ?? "");
    if (!token.startsWith("ahqa_")) throw new Error(`the kernel answered no credential for ${app.name}`);
    mkdirSync(`${secretsDir}/${app.name}`, { recursive: true, mode: 0o755 });
    writeFileSync(`${secretsDir}/${app.name}/${APP_TOKEN}`, token, { mode: 0o644 });
  };
}
