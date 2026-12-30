// The words a settings change is bound with (settings/say.ts writes them), and how any value reads as plain lines.
import { z } from "zod";

// Controls (a tab and a newline aside), bidirectional overrides, zero-width and tag characters.
export const HIDDEN_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;

/** `whole`: the value is all of it, exactly and readably; only then may it be approved without the full request. */
export const ChangeWords = z.object({ title: z.string(), rows: z.array(z.object({ label: z.string(), value: z.string(), whole: z.boolean() })) });
export type ChangeWords = z.infer<typeof ChangeWords>;
/** The words bound into a core tool's arguments, if it is a settings change that carries them. */
export const changeWords = (connection: string, args: unknown): ChangeWords | undefined =>
  connection === "core" ? z.object({ bound: z.object({ says: ChangeWords }) }).safeParse(args).data?.bound.says : undefined;

/** A key or tool name as plain words. */
export const plainWords = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_.:-]+/g, " ").trim().replace(/^./, (c) => c.toUpperCase());
const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Object.keys(v).length);

/** Any value as plain lines, nested data as labelled ones a step in. */
export function outline(v: unknown, pad = ""): string {
  if (empty(v)) return `${pad}(empty)`;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "object" && !empty(x) ? `${pad}- ${outline(x, `${pad}  `).trimStart()}` : outline(x, pad))).join("\n");
  if (typeof v === "object" && v !== null) return Object.entries(v).map(([k, x]) => (typeof x === "object" && !empty(x) ? `${pad}${plainWords(k)}:\n${outline(x, `${pad}  `)}` : `${pad}${plainWords(k)}: ${outline(x)}`)).join("\n");
  return `${pad}${typeof v === "boolean" ? (v ? "On" : "Off") : String(v)}`;
}
