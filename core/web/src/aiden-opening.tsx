// What Aiden's empty chat opens with: static words from the board (no model is called) and three asks. The first needs mail (Aiden
// walks through connecting it); the others work with nothing connected. With no working model, the chosen or typed words stay
// in the box while the owner connects one, and they come back to them.
import type { Opening } from "./ChatPane";
import { go, pathOf, useHash } from "./route";
import { useHome } from "./queries";
import { LinkButton } from "./ui";

const AIDEN = "chief-of-staff";
const MAIN = `agents/t/${AIDEN}`;
/** The last two need no account, no teammate set up and no web search (a Claude plan has none). */
export const NEEDS_REPLY = "Show me which messages need my reply";
const FIRST_ASKS = [NEEDS_REPLY, "What can you and your team do for me?", "Help me plan my week"];

/** The opening of `agent`'s empty chat; none for any agent but Aiden. */
export function useAidenOpening(agent: string): Opening | undefined {
  const model = useHome().data?.getStarted?.model;
  const at = pathOf(useHash());
  if (agent !== AIDEN) return undefined;
  // Back to the chat that holds the words: a new or named chat of Aiden's, else his main one (also from the side panel).
  const connect = `#/settings/model?then=${encodeURIComponent(at.startsWith(`${MAIN}/c/`) ? at : MAIN)}`;
  // Only a read that says so: while Home loads, nothing asks for a model.
  const missing = model?.ready === false;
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
    ...(missing ? { needsModel: () => go(connect) } : {}),
  };
}
