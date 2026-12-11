import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { Registry } from "./registry.ts";
import { HostRefused, type HostFn, type LiveCall } from "./workers.ts";

// Owner pairing for an attesting connection (not an adapter's account pairing, `auth: { pairing }`): the owner mints a one-time 128-bit code (15 minutes) on the Board, sends it
// from their own account (Telegram's `/start <code>`), and the connection's module redeems it with the identity that sent
// it. The kernel keeps the owner's identity per connection; the module reads it to say which messages are the owner's.

const PAIR_CODE_MS = 15 * 60_000;
// A code that has gone this long unused is stalled: the owner is shown what the connection can see of why (`pair_stalled`).
const STALL_MS = 60_000;
const OBSERVED_MS = 15_000;
const PairLink = z.object({ link: z.string().min(1), label: z.string().min(1).optional() });
const Observed = z.object({ observed: z.array(z.string().min(1).max(300)).max(8) });
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

export type Pairing = {
  /** `link`: the address that opens the pairing from the owner's phone, when the connection declares `pair_link` (`link_label`: it carries no code). */
  mint(connection: string): Promise<{ code: string; expires_at: string; link?: string; link_label?: string; command?: string } | Refusal>;
  /** Whether the owner is paired on the connection, and when they last were; `stalled` once the live code has gone unused for a minute. */
  status(connection: string): Promise<{ paired: boolean; paired_at?: string; stalled?: { observed: string[] } } | Refusal>;
};

export function ownerCode(d: {
  store: Store;
  ws: WorkspaceId;
  registry: Registry;
  /** The connection's own read tool (`tool`, or `connection.tool` of another connection of its module), run as the owner's page reads run; undefined when it fails. */
  read?: (connection: string, ref: string, args: Record<string, unknown>) => Promise<unknown>;
}): Pairing {
  // The board asks every two seconds; what a module saw is asked again only every so often (it may call the vendor).
  const seen = new Map<string, { code: string; at: number; observed: Promise<string[]> }>();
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
      const got = decl?.pair_link ? PairLink.safeParse(await d.read?.(connection, decl.pair_link, {}).catch(() => undefined)) : undefined;
      const link = got?.success ? (got.data.label ? got.data.link : `${got.data.link}${code}`) : undefined;
      return {
        code,
        expires_at: expires.toISOString(),
        ...(link ? { link } : {}),
        ...(got?.success && got.data.label ? { link_label: got.data.label } : {}),
        ...(decl?.pair_command ? { command: decl.pair_command.replaceAll("{code}", code) } : {}),
      };
    },
    async status(connection) {
      if (!d.registry.ownerOf(connection)) return refuse("unknown_connection", `no loaded module serves ${connection}`);
      if (!d.registry.attests(connection)) return refuse("no_pairing", `${connection} does not attest its sender, so it has no owner to pair`);
      const { rows } = await d.store.pool.query("select paired_at from core.connection_owners where workspace_id = $1 and connection = $2", [d.ws, connection]);
      const owner = rows[0] ? { paired: true, paired_at: new Date(String(rows[0].paired_at)).toISOString() } : { paired: false };
      // A live code that is still unused after a minute: what the connection can see of why (its own read, given when the code was shown).
      const live = await d.store.pool.query("select expires_at, hash from core.pairing_codes where workspace_id = $1 and connection = $2 and used_at is null and expires_at > now()", [d.ws, connection]);
      if (!live.rows[0]) return owner;
      const since = new Date(new Date(String(live.rows[0].expires_at)).getTime() - PAIR_CODE_MS);
      if (Date.now() - since.getTime() < STALL_MS) return owner;
      const tool = d.registry.ownerOf(connection)?.manifest.connections?.[connection]?.pair_stalled;
      const code = String(live.rows[0].hash);
      const known = seen.get(connection);
      // One look at a time per code: a slow vendor answer is shared by the polls that arrive while it is out.
      if (known && known.code === code && Date.now() - known.at < OBSERVED_MS) return { ...owner, stalled: { observed: await known.observed } };
      const observed = (async () => {
        const got = tool ? Observed.safeParse(await d.read?.(connection, tool, { since: since.toISOString() }).catch(() => undefined)) : undefined;
        return got?.success ? got.data.observed : [];
      })();
      seen.set(connection, { code, at: Date.now(), observed });
      return { ...owner, stalled: { observed: await observed } };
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
