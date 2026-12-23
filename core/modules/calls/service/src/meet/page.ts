// The one object the service talks to in the page (tab.ts), in a JavaScript world of its own that the page's code cannot reach.
import { account } from "./account.ts";
import { leave, look, muted, press, setUp, view } from "./call.ts";
import { captions, captionsOn } from "./captions.ts";
import { beginChat, chatOpen, newMessages, send } from "./chat.ts";
import { iAm, people } from "./people.ts";

let begun = false;

const meet = {
  account, look, leave, muted, press, send, view,
  /** Once Aiden has said what it is; `me` is its account's name. Meet can let somebody in muted; whoever mutes Aiden later is not overruled. */
  begin(notice: string, me: string): void {
    iAm(me);
    beginChat(notice);
    begun = true;
    setUp();
  },
  /** Everything new since the last time. Only after `begin`. */
  read() {
    // A page that Meet loaded again has forgotten what was written before that.
    if (!begun) throw new Error("nothing is read before Aiden says what it is");
    return { captions: captionsOn(), chat: chatOpen(), lines: captions(), messages: newMessages(), present: people() };
  },
};
export type Meet = typeof meet;
Object.assign(globalThis, { meet });
