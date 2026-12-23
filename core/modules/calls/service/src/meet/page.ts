// The one object the service talks to in the page (tab.ts), in a JavaScript world of its own that the page's code cannot reach.
import { address } from "./account.ts";
import { leave, look, muted, setUp } from "./call.ts";
import { captions, captionsOn } from "./captions.ts";
import { beginChat, chatOpen, newMessages, send } from "./chat.ts";
import { people } from "./people.ts";

let begun = false;

const meet = {
  address, look, leave, muted, send,
  /** Once the notice shows. Meet can let somebody in muted; whoever mutes Aiden later is not overruled. */
  begin(notice: string): void {
    beginChat(notice);
    begun = true;
    setUp();
  },
  /** Everything new since the last time. Only after `begin`. */
  read() {
    // A page that Meet loaded again has forgotten what was written before the notice.
    if (!begun) throw new Error("nothing is read before the notice shows");
    return { captions: captionsOn(), chat: chatOpen(), lines: captions(), messages: newMessages(), present: people() };
  },
};
export type Meet = typeof meet;
Object.assign(globalThis, { meet });
