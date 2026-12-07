// Types the web reads from the legacy board server's records.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type Advisory = { id: string; module: string; severity: string; fixed: string; summary: string; url: string };
