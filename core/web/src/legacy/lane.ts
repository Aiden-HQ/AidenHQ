// Types the web reads from the legacy board server's lane.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export interface LaneAgent {
  key: string;
  id: string;
  name: string;
}
