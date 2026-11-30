// What one `upstream` connection runs with: compile writes it as REMOTE_MCP (scripts/compiler/upstream.ts expandUpstreams) and
// its address as REMOTE_MCP_URL (or REMOTE_MCP_URL_FILE, a secret read at start). An empty or non-https address or an empty
// key is "not set up yet": the service still starts and says so.
import { existsSync, readFileSync } from "node:fs";

export interface RemoteConfig {
  /** The vendor's name in messages ("Glean"). */
  name: string;
  /** Undefined until its address (and header key) are set. */
  upstream?: URL;
  /** OAuth signed in on the board, or a fixed header carrying a key from the vault. */
  auth: "oauth" | { header: string; value: string };
  instructions: string;
  deny?: RegExp;
  lead: Record<string, string>;
  callTimeoutMs?: number;
  serviceKey?: string;
  readKey?: string;
  /** The kernel's key to /auth/* (the board's Connect, through the kernel's /v1/signin). */
  authKey?: string;
  reads: string[];
  stateDir: string;
}

interface RemoteMcp {
  name: string;
  auth: "oauth" | { header: string; secret_file: string };
  instructions: string;
  deny?: string[];
  lead?: Record<string, string>;
  timeout_s?: number;
}

const read = (file: string | undefined) => (file && existsSync(file) ? readFileSync(file, "utf8").trim() : "");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function readConfig(env: NodeJS.ProcessEnv): RemoteConfig {
  const c = JSON.parse(env.REMOTE_MCP ?? "") as RemoteMcp;
  const url = env.REMOTE_MCP_URL_FILE ? read(env.REMOTE_MCP_URL_FILE) : (env.REMOTE_MCP_URL ?? "").trim();
  const auth = c.auth === "oauth" ? ("oauth" as const) : { header: c.auth.header, value: read(c.auth.secret_file) };
  // A credential goes only over https (http on loopback: a local test server), whatever set the address.
  const secure = URL.canParse(url) && (new URL(url).protocol === "https:" || (new URL(url).protocol === "http:" && ["127.0.0.1", "localhost"].includes(new URL(url).hostname)));
  const ready = secure && (auth === "oauth" || Boolean(auth.value));
  return {
    name: c.name,
    ...(ready ? { upstream: new URL(url) } : {}),
    auth,
    instructions: c.instructions,
    ...(c.deny?.length ? { deny: new RegExp(c.deny.map(escape).join("|"), "i") } : {}),
    lead: c.lead ?? {},
    ...(c.timeout_s ? { callTimeoutMs: c.timeout_s * 1000 } : {}),
    serviceKey: read(env.MCP_SERVICE_TOKEN_FILE) || undefined,
    readKey: read(env.MCP_READ_TOKEN_FILE) || undefined,
    authKey: read(env.MCP_AUTH_TOKEN_FILE) || undefined,
    reads: (env.READ_TOOLS ?? "").split(",").filter(Boolean),
    stateDir: env.STATE_DIR ?? "/state",
  };
}
