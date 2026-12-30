// The one object the service talks to in the page (tab.ts), in a JavaScript world of its own that the page's code cannot reach.
import { account } from "./account.ts";
import { heard, leave, look, nameBefore, press, setUp, view } from "./call.ts";
import { captions, captionsOn } from "./captions.ts";
import { beginChat, chatOpen, newMessages, send } from "./chat.ts";
import { iAm, people } from "./people.ts";

let begun = false;

const meet = {
  account, heard, look, leave, press, send, setUp, view,
  /** Once Aiden is in and has typed what it is; `me` is its account's name, where that is known. */
  begin(notice: string, me: string): void {
    iAm(nameBefore(), me);
    beginChat(notice);
    begun = true;
  },
  /** Everything new since the last time. Only after `begin`. */
  read() {
    // A page that Meet loaded again has forgotten what was written before that.
    if (!begun) throw new Error("nothing is read before Aiden is in the call");
    return { captions: captionsOn(), chat: chatOpen(), lines: captions(), messages: newMessages(), present: people() };
  },
};
export type Meet = typeof meet;
Object.assign(globalThis, { meet });
