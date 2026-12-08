import { randomUUID } from "node:crypto";
import { z } from "zod";
import { append } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { HostRefused, type HostFn } from "./workers.ts";

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const Identify = z
  .strictObject({
    identity: z.string().min(1).max(200).optional(),
    hosts: z.record(z.string().regex(HOST), z.string().regex(/^[A-Za-z0-9]{1,64}$/)).refine((h) => Object.keys(h).length <= 20, "at most 20 hosts").optional(),
  })
  .refine((a) => a.identity !== undefined || a.hosts !== undefined, "name an identity or hosts");

/**
 * `account.identify`: a module reports the vendor's own name for the account its live call is bound to (a GitHub login, read
 * with that account's credential). The account is the kernel's record of the call, never an argument, and only a connection of
 * the calling module counts. It is a plain label (the owner's account, as the source names it): it carries no authority, and
 * owner pairing (`core.connection_owners`) is a different record. A new sign-in clears it until the module reports again.
 * `hosts`: the web addresses the vendor serves this account under, each with the vendor's id for it; the board opens links to
 * them in the vendor's app (`appHosts` of GET /api/board). Each field reported replaces its earlier value.
 */
export function accountIdentityFns(d: { store: Store; ws: WorkspaceId }): Record<string, HostFn> {
  return {
    "account.identify": {
      args: Identify,
      declared: (m) => Object.keys(m.manifest.connections ?? {}).length > 0,
      async run(call, args) {
        const { identity, hosts } = Identify.parse(args);
        const bound = call.bound;
        if (!bound) throw new HostRefused("account.identify speaks for the account a call is bound to, and this call has none");
        if (!call.module.manifest.connections?.[bound.connection]) throw new HostRefused(`${bound.connection} is not a connection of module ${call.module.name}`);
        const recorded = await d.store.tx(async (tx) => {
          const before = (await tx.query("select link_hosts from core.connection_accounts where workspace_id = $1 and connection = $2 and account = $3 for update", [d.ws, bound.connection, bound.account])).rows[0];
          if (!before) return false;
          await tx.query("update core.connection_accounts set identity = coalesce($4, identity), link_hosts = coalesce($5::jsonb, link_hosts) where workspace_id = $1 and connection = $2 and account = $3", [d.ws, bound.connection, bound.account, identity ?? null, hosts ? JSON.stringify(hosts) : null]);
          // The board's read carries the hosts (`appHosts`): a change reaches the open boards.
          if (hosts && JSON.stringify(before.link_hosts ?? null) !== JSON.stringify(hosts)) await append(tx, d.ws, { source: "connections", sourceId: `${bound.connection}:hosts:${randomUUID()}`, kind: "connection.hosts", actor: { kind: "system" }, body: { connection: bound.connection } });
          return true;
        });
        return { recorded };
      },
    },
  };
}
