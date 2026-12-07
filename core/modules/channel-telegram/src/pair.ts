import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "zod";

const GetMe = z.object({ ok: z.literal(true), result: z.object({ username: z.string().regex(/^\w{5,64}$/) }) });

// The bot's address in Telegram, less the pairing code: `/start <code>` pairs the chat (updates.ts redeems it). The kernel fills
// the saved bot token into the path of this declared read.
export async function botLink(_input: unknown, ctx: Pick<HostApi, "http">): Promise<{ link: string }> {
  const res = await ctx.http.fetch({ url: "https://api.telegram.org/bot<token>/getMe", credential: true });
  const me = GetMe.safeParse(JSON.parse(res.body));
  if (!me.success) throw new Error("Telegram didn't accept the bot token (getMe failed)");
  return { link: `https://t.me/${me.data.result.username}?start=` };
}
