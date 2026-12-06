// Types the web reads from the legacy board server's files.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export interface FileView {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  /** "me" for the user's uploads, else "agent". */
  by: "me" | "agent";
  /** The text version of another file (a PDF's), which the board doesn't list separately. */
  textOf: string | null;
}
