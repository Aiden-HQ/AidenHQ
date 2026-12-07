// The phones and desktops that get notifications: the Board's device list (enroll, rename, remove) and the owner's test of a
// notice channel. A device is a Web Push subscription row of the core (`core.push_subscriptions`); the key pair the Board's
// browser subscribes against, and that signs each push, is the vault's `vapid.json`, made on first use.
import { randomUUID } from "node:crypto";
import webpush from "web-push";
import { z } from "zod";
import { refuse, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { NotifyTestResult, Ok, PushAdded, PushList } from "./contract.ts";
import { NoInput, route, type AnyRoute } from "./route.ts";

export type PushDeps = {
  store: Store;
  // The vault's `vapid.json`; absent where no module host runs.
  vault?: { get(name: string): string | undefined; put(name: string, value: string): void };
  // One test message through one channel alone (the notice queue's `test`).
  notices?: { test(module: string): Promise<{ sent: boolean; off?: true; reason?: string }> };
};

const Vapid = z.object({ subject: z.string().min(1), publicKey: z.string().min(1), privateKey: z.string().min(1) });
const Label = z.string().trim().min(1).max(80);
// What a browser's `PushSubscription.toJSON()` holds; the service's endpoint is https and nothing else.
const Subscription = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2048),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});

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
    const keys = webpush.generateVAPIDKeys();
    const made = { subject: `mailto:${email}`, publicKey: keys.publicKey, privateKey: keys.privateKey };
    d.vault.put("vapid.json", JSON.stringify(made));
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
      input: z.object({ subscription: Subscription, label: Label }),
      output: PushAdded,
      async handle({ ws, user, input }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        if (!d.vault) return off();
        // One row per browser subscription: enrolling again keeps its id and takes the new name and keys.
        const id = randomUUID();
        const { rows } = await d.store.pool.query(
          `insert into core.push_subscriptions (workspace_id, id, endpoint, p256dh, auth, label) values ($1, $2, $3, $4, $5, $6)
           on conflict (workspace_id, endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label returning id`,
          [ws, id, input.subscription.endpoint, input.subscription.keys.p256dh, input.subscription.keys.auth, input.label],
        );
        return { id: String(rows[0]?.id) };
      },
    }),
    route({
      method: "PATCH",
      path: "/api/push/:id",
      auth: "session",
      input: z.object({ label: Label }),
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
      method: "POST",
      path: "/api/notify/test",
      auth: "session",
      input: z.object({ transport: z.string().min(1).max(100) }),
      output: NotifyTestResult,
      async handle({ user, input }) {
        if (!user) return refuse("not_owner", "sign in as the owner");
        return d.notices ? d.notices.test(input.transport) : { sent: false, off: true as const, reason: "no notices run in this build" };
      },
    }),
  ];
}
