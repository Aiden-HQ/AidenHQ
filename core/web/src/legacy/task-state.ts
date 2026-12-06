// Types the web reads from the legacy board server's task-state.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { StateRow } from "@aidenhq/sdk/task-state-types";

/**
 * A row with what its refs name, read from where the board already has it (see `shown`): `refLabel` for the primary reason's
 * `ref` (the web's one chip wording reads it), `refs` for each attention entry's and the blocker's (a card's callout reads those).
 */
export type ShownState = StateRow & { refLabel?: string; refs?: Record<string, string>; /** The name of the agent `waits_on` names. */ waits_on_name?: string };
