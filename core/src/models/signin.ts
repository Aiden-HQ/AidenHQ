// Sign-in for the model providers: ChatGPT's and Claude's plan logins (`providers/*-signin.ts`) and the pasted keys. A new
// login is checked with a real call before it replaces the saved one, and every outcome is a status on the provider's
// connection, so the Settings screen and the banner read one record.
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { keyedSerial } from "../proc/index.ts";
import { backoff } from "@aidenhq/core-sdk";
import { reportCheck, type ProviderSignin, type ProviderSigninDeps, type Tested } from "./check.ts";
import { chatgptSignin } from "./providers/chatgpt-signin.ts";
import { claudeSignin } from "./providers/claude-signin.ts";
import type { ProviderId } from "./types.ts";

export function providerSignin(d: ProviderSigninDeps): ProviderSignin {
  const chatgpt = chatgptSignin(d);
  const claude = claudeSignin(d);

  // A pasted key's check: connected, signed out when the provider refuses the key, otherwise failing with its words.
  async function keyTest(ws: WorkspaceId, id: ProviderId): Promise<Tested | Refusal> {
    const k = d.keys?.[id];
    if (!k) return refuse("not_wired", `${id}'s check isn't available on this install`);
    const tested = d.credentials.secret(k.secret) ?? "";
    const r = await k.check(tested);
    // A key saved while this check ran is that save's to report: the older key's answer never overwrites it.
    const current = (d.credentials.secret(k.secret) ?? "") === tested;
    if (current) await reportCheck(d, ws, id, r);
    if (r === true) return { state: "connected" };
    return refuse("signin_failed", r.message);
  }

  // A new key is checked on its own before it is saved, so no call ever runs on an unchecked key. A key the provider
  // refuses is never kept, and a working key stays until its replacement works; a key that fails for another reason (no
  // credit) is kept, so the next check needs no paste. Saves and checks of one provider's key run one at a time, so a
  // slow check never reports over a later one.
  const keySaves = keyedSerial<ProviderId>();
  async function saveKey(ws: WorkspaceId, id: ProviderId, key: string): Promise<Tested | Refusal> {
    const k = d.keys?.[id];
    if (!k) return refuse("no_key", `${id} takes no pasted key`);
    const { rows } = await d.store.pool.query("select status from core.connections where workspace_id = $1 and name = $2", [ws, id]);
    const working = rows[0]?.status === "connected" && Boolean(d.credentials.secret(k.secret));
    const r = await k.check(key);
    if (r === true) {
      await d.credentials.saveSecret(k.secret, key);
      await reportCheck(d, ws, id, r, { signin: {} });
      return { state: "connected" };
    }
    // `key_rejected`: the key itself is wrong, so nothing is kept. A transient failure below is kept as `problem`.
    if (r.kind === "auth") return refuse("key_rejected", "The provider didn't accept that key. Check it and paste it again.");
    if (working) return refuse("signin_failed", `That key didn't work, so the current one stays: ${r.message}`);
    await d.credentials.saveSecret(k.secret, key);
    await reportCheck(d, ws, id, r);
    return refuse("signin_failed", r.message);
  }

  async function keyAccepted(ws: WorkspaceId, id: ProviderId, k: NonNullable<NonNullable<typeof d.keys>[ProviderId]>): Promise<Tested | Refusal> {
    const observedAt = d.now();
    const key = d.credentials.secret(k.secret);
    if (!key || !(await k.accepts?.(key))) return refuse("signin_failed", `${id} doesn't take the saved key`);
    await reportCheck(d, ws, id, true, { observedAt });
    return { state: "connected" };
  }

  const test: ProviderSignin["test"] = (ws, id, code) => (id === "chatgpt" ? chatgpt.test(ws) : id === "claude" ? claude.test(ws, code ?? "") : keySaves(id, () => keyTest(ws, id)));

  const waits = new Map<ProviderId, { tries: number; next: number }>();
  return {
    connect: (ws, id) => (id === "chatgpt" ? chatgpt.connect(ws) : claude.connect(ws)),
    test,
    async recheck(ws, id, now) {
      const k = d.keys?.[id];
      // A key's other problems (no credit) only a paid call could disprove, which is never made unasked.
      const { rows } = await d.store.pool.query("select 1 from core.connections where workspace_id = $1 and name = $2 and status = any($3) and last_ok_at is not null", [ws, id, k ? ["needs_connect"] : ["needs_connect", "problem"]]);
      if (!rows.length) return void waits.delete(id);
      const wait = waits.get(id) ?? { tries: 0, next: 0 };
      if (wait.next > now) return;
      waits.set(id, { tries: wait.tries + 1, next: now + backoff(wait.tries, { firstMs: 60_000, maxMs: 30 * 60_000 }) });
      const r = k ? await keySaves(id, () => keyAccepted(ws, id, k)) : await test(ws, id);
      if ("state" in r && r.state === "connected") waits.delete(id);
    },
    setKey: (ws, id, key) => keySaves(id, () => saveKey(ws, id, key)),
    async disconnect(ws, id) {
      if (id === "chatgpt") await chatgpt.disconnect(ws);
      else {
        const refused = await claude.disconnect(ws);
        if (refused) return refused;
      }
      await d.report(ws, id, { status: "needs_connect", account: null, forget: true });
      return { ok: true };
    },
  };
}
