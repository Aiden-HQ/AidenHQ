// One vendor's remote MCP server, passed through whole (src/vendor/proxy.ts): the kernel decides which tools each agent reaches,
// from the module's tags and its grants. OAuth signs in from the board (through the kernel's /v1/signin/<module>); a header
// connection sends its key from the vault. The module adds only a deny list and lead lines, declared in its module.yaml.
import type { IncomingMessage } from "node:http";
import type { Logger } from "pino";
import { oauth, staticAuth } from "@aidenhq/sdk/vendor/oauth";
import { createVendorProxy, type VendorProxy } from "@aidenhq/sdk/vendor/proxy";
import type { RemoteConfig } from "./config.js";

export function createRemote(cfg: RemoteConfig, log: Logger, caller: (req: IncomingMessage) => Promise<unknown>): VendorProxy {
  const auth = cfg.auth === "oauth" ? oauth({ name: cfg.name, mcpUrl: cfg.upstream?.toString() ?? "", stateDir: cfg.stateDir }) : staticAuth(cfg.auth.value ? { [cfg.auth.header]: cfg.auth.value } : {});
  return createVendorProxy({
    name: cfg.name,
    upstream: cfg.upstream,
    auth,
    log,
    serviceKey: cfg.serviceKey,
    readKey: cfg.readKey,
    reads: cfg.reads,
    authKey: cfg.authKey,
    caller,
    instructions: cfg.instructions,
    callTimeoutMs: cfg.callTimeoutMs,
    stateDir: cfg.stateDir,
    hooks: {
      ...(cfg.deny ? { deny: cfg.deny } : {}),
      tools: (tools) => tools.map((t) => (cfg.lead[t.name] ? { ...t, description: `${cfg.lead[t.name]} ${t.description ?? ""}`.trim() } : t)),
    },
  });
}
