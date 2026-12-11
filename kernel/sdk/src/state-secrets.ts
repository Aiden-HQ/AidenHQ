// A connector's runtime state (its sign-in's token pair, a registered client, the accounts it keeps): saved through the kernel,
// which writes the module's own secret store and answers only once the write is persisted (POST /v1/state/<name>,
// kernel/src/state-secrets.ts). The caller is known by its connection's service key, so it can write nothing but its own
// module's state; the target is never part of the request. Node built-ins only.
import { readFileSync } from "node:fs";

/** A state file's name: what the kernel accepts, one path segment. */
export const STATE_NAME = /^[\w.-]{1,100}$/;
/** The most one state file holds (the kernel's cap). */
export const STATE_MAX = 64 * 1024;

export interface StateOptions {
  /** The kernel's backplane (default AIDENHQ_KERNEL_URL, else the host bridge address every module reaches). */
  url?: string;
  /** The module's service key (default: the file named by MCP_SERVICE_TOKEN_FILE, else MCP_TOKEN_FILE). */
  key?: string | (() => string);
  fetchImpl?: typeof fetch;
}

const keyFromEnv = () => {
  const file = process.env.MCP_SERVICE_TOKEN_FILE ?? process.env.MCP_TOKEN_FILE;
  return file ? readFileSync(file, "utf8").trim() : "";
};

/** Whether this process can reach the kernel to save state (a key file is set); a dev or test run without one writes its own folder. */
export const canSaveState = (o: StateOptions = {}) => Boolean(o.key ?? process.env.MCP_SERVICE_TOKEN_FILE ?? process.env.MCP_TOKEN_FILE);

/** Saves `text` as the module's state file `name`; resolves with the committed version once the kernel has persisted it, rejects otherwise. */
export async function saveState(name: string, text: string, o: StateOptions = {}): Promise<string> {
  if (!STATE_NAME.test(name)) throw new Error(`state file name ${JSON.stringify(name)} is not one path segment (letters, digits, . _ -)`);
  if (Buffer.byteLength(text) > STATE_MAX) throw new Error(`state file ${name} is over ${STATE_MAX} bytes`);
  const key = typeof o.key === "function" ? o.key() : (o.key ?? keyFromEnv());
  if (!key) throw new Error("no service key to save state with (MCP_SERVICE_TOKEN_FILE)");
  const url = (o.url ?? process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130").replace(/\/$/, "");
  const r = await (o.fetchImpl ?? fetch)(`${url}/v1/state/${name}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "text/plain; charset=utf-8" }, body: text, signal: AbortSignal.timeout(30_000) });
  const body = (await r.json().catch(() => ({}))) as { version?: unknown; error?: { message?: unknown } };
  if (!r.ok || typeof body.version !== "string") throw new Error(`the kernel did not save ${name} (${r.status}${body.error?.message ? `: ${String(body.error.message).slice(0, 200)}` : ""})`);
  return body.version;
}
