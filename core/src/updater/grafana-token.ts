// The Viewer service-account token monitoring's mcp-grafana reads metrics with. Grafana makes it only through its own API (signed in
// as admin with the vault's `grafana_admin_password`), so the updater, which holds the vault, keeps it in place: every round it
// finds Grafana up and the token missing or refused and makes a new one. One path for a fresh install, a cutover (legacy's Grafana
// database is not carried, so its token is dead) and a wiped Grafana volume; with no password in the vault there is no local Grafana.
import { chmodSync, chownSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { UID, type Paths } from "./compose.ts";
import { errText } from "../kinds/index.ts";

/** Grafana is published on the host's loopback here (monitoring's module). */
export const GRAFANA_URL = "http://127.0.0.1:3131";
export const GRAFANA_PASSWORD = "grafana_admin_password";
export const GRAFANA_TOKEN = "grafana_service_account_token";
export const GRAFANA_TOKEN_MS = 60_000;
const VIEWER = "aidenhq-viewer";
const Made = z.object({ id: z.number().optional() });
const Found = z.object({ serviceAccounts: z.array(z.object({ id: z.number(), name: z.string() })).default([]) });
const Key = z.object({ key: z.string().optional() });

export type GrafanaTokenDeps = {
  paths: Paths;
  fetch?: typeof fetch;
  now?(): Date;
  /** A failure Grafana's own answer explains (a password it refuses): told to the owner, once a day. */
  alert(id: string, text: string): Promise<void>;
};

const read = (paths: Paths, name: string) => (existsSync(join(paths.secrets, name)) ? readFileSync(join(paths.secrets, name), "utf8").trim() : "");

/** In place, never a rename: mcp-grafana mounts the file and reads it on each call, and a renamed file leaves it holding the deleted one.
 * Readable by the vault's group as `provision --shared` leaves it, owned by the kernel's uid like the rest of the vault. */
function writeInPlace(paths: Paths, name: string, text: string) {
  const file = join(paths.secrets, name);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "w", 0o640);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  chmodSync(file, 0o640);
  if (process.getuid?.() === 0) chownSync(file, UID, UID);
}

/** One round. Null when there is nothing to do (no local Grafana, not up yet, or its token already works), else what it made. */
export async function ensureGrafanaToken(d: GrafanaTokenDeps): Promise<string | null> {
  const password = read(d.paths, GRAFANA_PASSWORD);
  if (!password) return null;
  const http = d.fetch ?? fetch;
  const call = (path: string, init: RequestInit, headers: Record<string, string>) => http(`${GRAFANA_URL}${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
  // Grafana starts a while after `up` (and only a release that places monitoring has one): not up is not a failure, the next round asks again.
  if (!(await call("/api/health", {}, {}).then((r) => r.ok, () => false))) return null;
  const have = read(d.paths, GRAFANA_TOKEN);
  if (have && (await call("/api/user", {}, { authorization: `Bearer ${have}` }).then((r) => r.ok, () => false))) return null;
  const admin = { authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`, "content-type": "application/json" };
  const told = async (what: string) => {
    const day = (d.now?.() ?? new Date()).toISOString().slice(0, 10);
    await d.alert(`grafana-token:${day}`, `Grafana is up but its Viewer token could not be made (${what}): agents cannot read metrics until it is. Check that grafana_admin_password is the password Grafana was first started with.`);
    throw new Error(what);
  };
  const made = await call("/api/serviceaccounts", { method: "POST", body: JSON.stringify({ name: VIEWER, role: "Viewer" }) }, admin);
  let id: number | undefined;
  if (made.ok) id = Made.parse(await made.json()).id;
  else if (made.status === 400 || made.status === 409) {
    const found = Found.parse(await (await call(`/api/serviceaccounts/search?query=${VIEWER}`, {}, admin)).json());
    id = found.serviceAccounts.find((a) => a.name === VIEWER)?.id;
  } else return told(`Grafana refused the service account, HTTP ${made.status}`);
  if (id === undefined) return told("Grafana made no service account id");
  const stamp = (d.now?.() ?? new Date()).toISOString().replace(/[^0-9]/g, "");
  const tok = await call(`/api/serviceaccounts/${id}/tokens`, { method: "POST", body: JSON.stringify({ name: `aidenhq-${stamp}` }) }, admin);
  const key = tok.ok ? Key.parse(await tok.json()).key : undefined;
  if (!key) return told(`Grafana made no token, HTTP ${tok.status}`);
  writeInPlace(d.paths, GRAFANA_TOKEN, key);
  return "grafana: minted a Viewer service-account token and stored it in the vault";
}

/** Runs `ensureGrafanaToken` every `ms`, never two at once; what it makes is said, a failure is logged once per cause. */
export function startGrafanaToken(d: GrafanaTokenDeps, ms = GRAFANA_TOKEN_MS): { stop(): void } {
  let busy = false;
  let last = "";
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const line = await ensureGrafanaToken(d);
      if (line) console.error(`updater: ${line}`);
      last = "";
    } catch (e) {
      const text = errText(e);
      if (text !== last) console.error("updater: making Grafana's Viewer token failed:", text);
      last = text;
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), ms);
  return { stop: () => clearInterval(timer) };
}
