// What Aiden's empty chat opens with: static words from the board (no model is called) and three asks that work with nothing
// connected. With no working model, the chosen ask stays in the box while the owner connects one, and they come back to it.
import type { Opening } from "./ChatPane";
import { go } from "./route";
import { useHome } from "./queries";
import { LinkButton } from "./ui";

const AIDEN = "chief-of-staff";
const CONNECT = `#/settings/model?then=agents/t/${AIDEN}`;
/** Each works from the first minute: no account, no teammate set up, no web search (a Claude plan has none). */
const FIRST_ASKS = ["What can you and your team do for me?", "Help me plan my week: ask me what's on my plate", "Research how to run a good weekly review, and keep it short"];

/** The opening of `agent`'s empty chat; none for any agent but Aiden. */
export function useAidenOpening(agent: string): Opening | undefined {
  const model = useHome().data?.getStarted?.model;
  if (agent !== AIDEN) return undefined;
  // Only a read that says so: while Home loads, nothing asks for a model.
  const missing = model?.ready === false;
  return {
    greeting: (
      <>
        <p>Hi, I'm Aiden, your chief of staff. Pick a place to start, or just tell me what you need.</p>
        {missing && (
          <>
            <p>I need an AI model before I can reply.</p>
            <LinkButton variant="primary" href={CONNECT}>Connect a model</LinkButton>
          </>
        )}
      </>
    ),
    starters: FIRST_ASKS,
    ...(missing ? { onStarter: () => go(CONNECT) } : {}),
  };
}
