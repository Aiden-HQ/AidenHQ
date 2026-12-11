// The phones and desktops that get notifications: the Board's device list (enroll, rename, remove) and the owner's test of a
// notice channel. A device is a Web Push subscription row of the core (`core.push_subscriptions`); the key pair the Board's
// browser subscribes against, and that signs each push, is the vault's `vapid.json`, made on first use. Enrolling also
// pairs the browser as a device (`core.devices`): its key, returned once, is what the worker's Approve and Reject decide
// with (`POST /api/decisions/:id`). Removing the device, or enrolling it again, revokes that key in the database.
import { randomUUID } from "node:crypto";
import { generateVAPIDKeys } from "web-push";
import { z } from "zod";
import type { Identity } from "../identity/index.ts";
import { refuse, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { NotifyChannels, NotifyTestInput, NotifyTestResult, Ok, PushAdd, PushAdded, PushList, PushRename } from "./contract.ts";
import { NoInput, route, type AnyRoute } from "./route.ts";

export type PushDeps = {
  store: Store;
  devices: Pick<Identity, "session" | "holdSession" | "issueDevice">;
  // The vault's `vapid.json`; absent where no module host runs.
  vault?: { get(name: string): string | undefined; put(name: string, value: string): void };
  // One test message through one channel alone (the notice queue's `test`).
  notices?: { test(module: string): Promise<{ sent: boolean; off?: true; reason?: string }>; ready(): Promise<{ module: string; up: boolean }[]> };
};

const Vapid = z.object({ subject: z.string().min(1), publicKey: z.string().min(1), privateKey: z.string().min(1) });
export function pushRoutes(d: PushDeps): AnyRoute[] {
  const off = () => refuse("not_wired", "Push notifications aren't set up on this server.");
  // The key pair, made once from the owner's email as its contact.
  async function vapid(ws: WorkspaceId, email: string): Promise<z.infer<typeof Vapid> | undefined> {
    if (!d.vault) return undefined;
    const have = (() => {
      try {
        return Vapid.safeParse(JSON.parse(d.vault.get("vapid.json") ?? ""));
      } catch {
        return undefined;
      }
    })();
    if (have?.success) return have.data;
    const keys = generateVAPIDKeys();
    const made = { subject: `mailto:${email}`, publicKey: keys.publicKey, privateKey: keys.privateKey };
    await d.vault.put("vapid.json", JSON.stringify(made));
    return made;
  }
  const emailOf = async (user: string): Promise<string> => String((await d.store.pool.query('select email from core.users where id = $1', [user])).rows[0]?.email ?? "");
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
  const devices = async (ws: WorkspaceId) =>
    (await d.store.pool.query("select id, label, created_at, last_ok from core.push_subscriptions where workspace_id = $1 order by created_at, id", [ws])).rows.map((r) => ({ id: String(r.id), label: String(r.label), created: iso(r.created_at) ?? "", last_ok: iso(r.last_ok) }));

  return [
    route({
      method: "GET",
      path: "/api/push",
      auth: "session",
      input: NoInput,
      output: PushList,
      async handle({ ws, user }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        const key = await vapid(ws, await emailOf(user));
        return key ? { key: key.publicKey, devices: await devices(ws) } : off();
      },
    }),
    route({
      method: "POST",
      path: "/api/push",
      auth: "session",
      input: PushAdd,
      output: PushAdded,
      async handle({ ws, user, input, req }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        if (!d.vault) return off();
        const s = await d.devices.session(req.headers.get("cookie") ?? "");
        if (!s) return refuse("not_owner", "sign in as the owner");
        // One row per browser subscription: enrolling again keeps its id and takes the new name, keys and device key.
        return d.store.tx(async (tx) => {
          if (!(await d.devices.holdSession(tx, s))) return refuse("not_owner", "sign in as the owner");
          // A new key for a device still listed, on its own endpoint: a device removed meanwhile stays removed.
          if (input.rekey !== undefined) {
            const held = await tx.query("select 1 from core.push_subscriptions where workspace_id = $1 and id = $2 and endpoint = $3 for update", [ws, input.rekey, input.subscription.endpoint]);
            if (!held.rowCount) return refuse("not_found", "no such device");
            const paired = await d.devices.issueDevice(tx, ws, user, input.label);
            await tx.query("update core.push_subscriptions set device_id = $3 where workspace_id = $1 and id = $2", [ws, input.rekey, paired.device]);
            return { id: input.rekey, key: paired.deviceKey };
          }
          const paired = await d.devices.issueDevice(tx, ws, user, input.label);
          const { rows } = await tx.query(
            `insert into core.push_subscriptions (workspace_id, id, endpoint, p256dh, auth, label, device_id) values ($1, $2, $3, $4, $5, $6, $7)
             on conflict (workspace_id, endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, device_id = excluded.device_id returning id`,
            [ws, randomUUID(), input.subscription.endpoint, input.subscription.keys.p256dh, input.subscription.keys.auth, input.label, paired.device],
          );
          return { id: String(rows[0]?.id), key: paired.deviceKey };
        });
      },
    }),
    route({
      method: "PATCH",
      path: "/api/push/:id",
      auth: "session",
      input: PushRename,
      output: Ok,
      async handle({ ws, user, params, input }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        const r = await d.store.pool.query("update core.push_subscriptions set label = $3 where workspace_id = $1 and id = $2", [ws, params.id ?? "", input.label]);
        return r.rowCount ? { ok: true } : refuse("not_found", "no such device");
      },
    }),
    route({
      method: "DELETE",
      path: "/api/push/:id",
      auth: "session",
      input: NoInput,
      output: Ok,
      async handle({ ws, user, params }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        const r = await d.store.pool.query("delete from core.push_subscriptions where workspace_id = $1 and id = $2", [ws, params.id ?? ""]);
        return r.rowCount ? { ok: true } : refuse("not_found", "no such device");
      },
    }),
    route({
      method: "GET",
      path: "/api/notify/channels",
      auth: "session",
      input: NoInput,
      output: NotifyChannels,
      async handle({ user }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        return { channels: d.notices ? await d.notices.ready() : [] };
      },
    }),
    route({
      method: "POST",
      path: "/api/notify/test",
      auth: "session",
      input: NotifyTestInput,
      output: NotifyTestResult,
      async handle({ user, input }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        return d.notices ? d.notices.test(input.transport) : { sent: false, off: true as const, reason: "no notices run in this build" };
      },
    }),
  ];
}
