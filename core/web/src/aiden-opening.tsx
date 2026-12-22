// What Aiden's empty chat opens with: static words from the board (no model is called) and three asks. The first needs mail (Aiden
// walks through connecting it); the others work with nothing connected. With no working model, the chosen or typed words stay
// in the box while the owner connects one, and they come back to them.
import type { Opening } from "./ChatPane";
import { go } from "./route";
import { useHome } from "./queries";
import { LinkButton } from "./ui";

const AIDEN = "chief-of-staff";
const MAIN = `agents/t/${AIDEN}`;
/** The last two need no account, no teammate set up and no web search (a Claude plan has none). */
export const NEEDS_REPLY = "Show me which messages need my reply";
const FIRST_ASKS = [NEEDS_REPLY, "What can you and your team do for me?", "Help me plan my week"];

/** The opening of `agent`'s empty chat (`chat`: the one shown; none for the main chat); none for any agent but Aiden. */
export function useAidenOpening(agent: string, chat?: string): Opening | undefined {
  const home = useHome();
  const model = home.data?.getStarted?.model;
  if (agent !== AIDEN) return undefined;
  // Back to the chat that holds the words, also from the side panel.
  const connect = `#/settings/model?then=${encodeURIComponent(chat ? `${MAIN}/c/${chat}` : MAIN)}`;
  // Only a read that says so asks for a model. Until the first read lands the send waits; a failed read lets it go.
  const missing = model?.ready === false;
  const waiting = !home.data && !home.error;
  return {
    greeting: (
      <>
        <p>Hi, I'm Aiden, your chief of staff. Pick a place to start, or just tell me what you need.</p>
        {missing && (
          <>
            <p>I need an AI model before I can reply.</p>
            <LinkButton variant="primary" href={connect}>Connect a model</LinkButton>
          </>
        )}
      </>
    ),
    starters: FIRST_ASKS,
    waiting,
    ...(missing ? { needsModel: () => go(connect) } : {}),
  };
}
