// Where a connection's adapter listens: the compose service the updater placed for it, reached by the transport service's name on the
// internal network (the service carries that name as an alias). Absent until the module host has loaded the manifests.
import type { AdapterAt, Registry } from "../modhost/index.ts";

export const ADAPTER_PORT = 8090;

export function adapterAt(registry: Registry | undefined, connection: string): AdapterAt | undefined {
  for (const m of registry?.modules.values() ?? []) {
    const t = m.manifest.connections?.[connection]?.transport;
    if (t?.kind === "adapter") return { service: t.service, url: `http://${t.service}:${ADAPTER_PORT}/mcp` };
  }
  return undefined;
}
