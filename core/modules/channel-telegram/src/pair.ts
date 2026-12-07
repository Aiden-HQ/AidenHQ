import type { HostApi } from "@aidenhq/core-sdk";

// The bot's address in Telegram, less the pairing code: `/start <code>` pairs the chat (updates.ts redeems it). The kernel fills
// the saved bot token into the path of this declared read.
export async function botLink(_input: unknown, ctx: Pick<HostApi, "http">): Promise<{ link: string }> {
  const res = await ctx.http.fetch({ url: "https://api.telegram.org/bot<token>/getMe", credential: true });
  const body = JSON.parse(res.body) as { ok?: boolean; result?: { username?: unknown } };
  const name = body.ok ? body.result?.username : undefined;
  if (typeof name !== "string" || !/^\w{5,64}$/.test(name)) throw new Error("Telegram didn't accept the bot token (getMe failed)");
  return { link: `https://t.me/${name}?start=` };
}
