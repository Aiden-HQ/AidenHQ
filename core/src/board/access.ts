// The vault secret a switch to the tailnet needs on a host that is not on one: the updater joins it with `tailscale_authkey`
// (updater/exposure.ts joinWithVaultKey), so the owner sets it here and the switch needs no shell on the host. The key is written to
// the vault and never read back: the board only learns whether one is there.
import type { AnyRoute } from "./route.ts";
import { on } from "./route.ts";

type AccessDeps = { vault: { get(name: string): string | undefined; put(name: string, value: string): void | Promise<void> } };

const TAILNET_KEY = "tailscale_authkey";

export function accessRoutes(d: AccessDeps): AnyRoute[] {
  return [
    on("GET /api/access/tailnet-key", async () => ({ set: Boolean(d.vault.get(TAILNET_KEY)) })),
    on("POST /api/access/tailnet-key", async ({ input }) => {
      await d.vault.put(TAILNET_KEY, input.key);
      return { ok: true as const };
    }),
  ];
}
