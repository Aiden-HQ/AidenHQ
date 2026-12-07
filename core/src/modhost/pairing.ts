import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { Registry } from "./registry.ts";
import { HostRefused, type HostFn, type LiveCall } from "./workers.ts";

// Owner pairing for an attesting connection (not an adapter's account pairing, `auth: { pairing }`): the owner mints a one-time 128-bit code (15 minutes) on the Board, sends it
// from their own account (Telegram's `/start <code>`), and the connection's module redeems it with the identity that sent
// it. The kernel keeps the owner's identity per connection; the module reads it to say which messages are the owner's.

export const PAIR_CODE_MS = 15 * 60_000;
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

export type Pairing = {
  /** `link`: the address that opens the pairing from the owner's phone, when the connection declares `pair_link`. */
  mint(connection: string): Promise<{ code: string; expires_at: string; link?: string; command?: string } | Refusal>;
  /** Whether the owner is paired on the connection, and when they last were. */
  status(connection: string): Promise<{ paired: boolean; paired_at?: string } | Refusal>;
};

export function pairing(d: { store: Store; ws: WorkspaceId; registry: Registry; linkBase?: (connection: string, tool: string) => Promise<string | undefined> }): Pairing {
  return {
    async mint(connection) {
      if (!d.registry.ownerOf(connection)) return refuse("unknown_connection", `no loaded module serves ${connection}`);
      if (!d.registry.attests(connection)) return refuse("no_pairing", `${connection} does not attest its sender, so it has no owner to pair`);
      const code = randomBytes(16).toString("base64url");
      const expires = new Date(Date.now() + PAIR_CODE_MS);
      // Only the newest code is live (one unused row per connection): an older one handed out earlier can't pair later.
      await d.store.pool.query(
        `insert into core.pairing_codes (workspace_id, hash, connection, expires_at) values ($1, $2, $3, $4)
         on conflict (workspace_id, connection) where used_at is null do update set hash = excluded.hash, expires_at = excluded.expires_at`,
        [d.ws, hash(code), connection, expires],
      );
      // A link that can't be made (the bot's token is not saved yet) leaves the code alone: the owner can still send it by hand.
      const decl = d.registry.ownerOf(connection)?.manifest.connections?.[connection];
      const base = decl?.pair_link ? await d.linkBase?.(connection, decl.pair_link).catch(() => undefined) : undefined;
      return { code, expires_at: expires.toISOString(), ...(base ? { link: `${base}${code}` } : {}), ...(decl?.pair_command ? { command: decl.pair_command.replaceAll("{code}", code) } : {}) };
    },
    async status(connection) {
      if (!d.registry.ownerOf(connection)) return refuse("unknown_connection", `no loaded module serves ${connection}`);
      if (!d.registry.attests(connection)) return refuse("no_pairing", `${connection} does not attest its sender, so it has no owner to pair`);
      const { rows } = await d.store.pool.query("select paired_at from core.connection_owners where workspace_id = $1 and connection = $2", [d.ws, connection]);
      return rows[0] ? { paired: true, paired_at: new Date(String(rows[0].paired_at)).toISOString() } : { paired: false };
    },
  };
}

const Redeem = z.strictObject({ connection: z.string().min(1), code: z.string().min(1).max(100), identity: z.string().min(1).max(200) });
const Owner = z.strictObject({ connection: z.string().min(1) });

// `pairing.redeem` and `pairing.owner`, for a module's own attesting connections only.
export function pairingFns(d: { store: Store; ws: WorkspaceId; registry: Registry }): Record<string, HostFn> {
  const own = (call: LiveCall, connection: string) => {
    if (!call.module.manifest.connections?.[connection] || !d.registry.attests(connection)) throw new HostRefused(`${connection} is not an attesting connection of module ${call.module.name}`);
  };
  const declared = (m: LiveCall["module"]) => Object.keys(m.manifest.connections ?? {}).some((c) => d.registry.attests(c));
  return {
    // One transaction: the code is used up and the identity recorded together, so a code pairs exactly once.
    "pairing.redeem": {
      args: Redeem,
      declared,
      async run(call, args) {
        const a = Redeem.parse(args);
        own(call, a.connection);
        return d.store.tx(async (tx) => {
          const { rows } = await tx.query(
            "update core.pairing_codes set used_at = now() where workspace_id = $1 and hash = $2 and connection = $3 and used_at is null returning expires_at > now() as live",
            [d.ws, hash(a.code), a.connection],
          );
          if (!rows[0]) return { paired: false, why: "wrong" };
          if (rows[0].live !== true) return { paired: false, why: "expired" };
          await tx.query(
            `insert into core.connection_owners (workspace_id, connection, identity) values ($1, $2, $3)
             on conflict (workspace_id, connection) do update set identity = excluded.identity, paired_at = now()`,
            [d.ws, a.connection, a.identity],
          );
          return { paired: true };
        });
      },
    },
    "pairing.owner": {
      args: Owner,
      declared,
      async run(call, args) {
        const a = Owner.parse(args);
        own(call, a.connection);
        const { rows } = await d.store.pool.query("select identity from core.connection_owners where workspace_id = $1 and connection = $2", [d.ws, a.connection]);
        return { identity: typeof rows[0]?.identity === "string" ? rows[0].identity : null };
      },
    },
  };
}
