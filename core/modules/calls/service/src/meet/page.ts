// The one object the service talks to in the page (tab.ts), in a JavaScript world of its own that the page's code cannot reach.
import { address } from "./account.ts";
import { leave, look, muted, setUp } from "./call.ts";
import { captions, captionsOn } from "./captions.ts";
import { beginChat, chatOpen, newMessages, send } from "./chat.ts";
import { people } from "./people.ts";

const meet = {
  address, look, leave, muted, send,
  /** Once the notice shows. Meet can let somebody in muted; whoever mutes Aiden later is not overruled. */
  begin(notice: string): void {
    beginChat(notice);
    setUp();
  },
  /** Everything new since the last time. Only after `begin`. */
  read: () => ({ captions: captionsOn(), chat: chatOpen(), lines: captions(), messages: newMessages(), people: people() }),
};
export type Meet = typeof meet;
Object.assign(globalThis, { meet });
