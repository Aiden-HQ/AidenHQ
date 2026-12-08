import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { HostRefused, type HostFn } from "./workers.ts";

const Identify = z.strictObject({ identity: z.string().min(1).max(200) });

/**
 * `account.identify`: a module reports the vendor's own name for the account its live call is bound to (a GitHub login, read
 * with that account's credential). The account is the kernel's record of the call, never an argument, and only a connection of
 * the calling module counts. It is a plain label (the owner's account, as the source names it): it carries no authority, and
 * owner pairing (`core.connection_owners`) is a different record. A new sign-in clears it until the module reports again.
 */
export function accountIdentityFns(d: { store: Store; ws: WorkspaceId }): Record<string, HostFn> {
  return {
    "account.identify": {
      args: Identify,
      declared: (m) => Object.keys(m.manifest.connections ?? {}).length > 0,
      async run(call, args) {
        const { identity } = Identify.parse(args);
        const bound = call.bound;
        if (!bound) throw new HostRefused("account.identify speaks for the account a call is bound to, and this call has none");
        if (!call.module.manifest.connections?.[bound.connection]) throw new HostRefused(`${bound.connection} is not a connection of module ${call.module.name}`);
        const r = await d.store.pool.query("update core.connection_accounts set identity = $4 where workspace_id = $1 and connection = $2 and account = $3", [d.ws, bound.connection, bound.account, identity]);
        return { recorded: (r.rowCount ?? 0) > 0 };
      },
    },
  };
}
