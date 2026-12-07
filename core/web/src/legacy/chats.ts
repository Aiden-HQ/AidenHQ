// Types the web reads from the legacy board server's chats.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

/** A multiple-choice question an agent asks (recommended option first); the owner may always answer in his own words. */
export type Question = { question: string; options: string[]; multi?: boolean };
