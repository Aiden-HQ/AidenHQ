import type { HostApi } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The bot's address in Telegram, less the pairing code: `/start <code>` pairs the chat (updates.ts redeems it). The kernel fills
// the saved bot token into the path of this declared read.
export async function botLink(_input: unknown, ctx: Pick<HostApi, "http">): Promise<{ link: string }> {
  const res = await ctx.http.fetch({ url: "https://api.telegram.org/bot<token>/getMe", credential: true });
  const body: unknown = JSON.parse(res.body);
  const name = isMap(body) && body.ok === true && isMap(body.result) ? body.result.username : undefined;
  if (typeof name !== "string" || !/^\w{5,64}$/.test(name)) throw new Error("Telegram didn't accept the bot token (getMe failed)");
  return { link: `https://t.me/${name}?start=` };
}
