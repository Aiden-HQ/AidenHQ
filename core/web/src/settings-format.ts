// Settings in the owner's words: a schedule's cron as "weekdays 8:45 AM", a model id as its short name, a change as the exact
// instance.yaml lines it asks for. Pure, so it is tested without a browser (test/settings-format.test.ts).
import { describeCron } from "@aidenhq/sdk/schedule";
import { clockFormat } from "./time-format.js";
import type { SettingRow } from "./kernel-settings";
import { plural } from "./format";

/** A cron line in plain words, in the owner's clock format (describeCron). A minute step that doesn't divide the hour (every 45) restarts at :00, so it is shown as the line itself rather than as "every 45 min". */
export const cronText = (cron: string) => {
  const step = /^\*\/(\d+)\s/.exec(cron.trim());
  return step && 60 % Number(step[1]) !== 0 ? cron.trim() : describeCron(cron, clockFormat());
};

/** "openrouter/~deepseek/deepseek-flash-latest" → "deepseek-flash": the part a person recognizes. */
export const modelShort = (id: string) => (id ? id.split("/").at(-1)!.replace(/^~/, "").replace(/-latest$/, "") : "");

/** What a host-applied row says about its change (the kernel's `host`, and why it failed in `hostDetail`); null when it applied. */
export function hostWords(r: SettingRow): string | null {
  if (r.host === "pending") return "Applying…";
  if (r.host === "waiting_updater") return "Saved. Applies when the updater is running.";
  if (r.host === "failed") return r.hostDetail ? `The host couldn't apply this change: ${r.hostDetail}` : "The host couldn't apply this change.";
  return null;
}

const MAX_LISTED = 3;
const itemName = (x: unknown): string => {
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    const n = o.name ?? o.repo ?? o.title ?? o.id;
    return typeof n === "string" || typeof n === "number" ? String(n) : "item";
  }
  return String(x);
};
const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length);

const noun = (k: string) => k.replace(/_/g, " ").replace(/s$/, "");
const listText = (v: unknown[], word: string) => {
  const names = v.map(itemName);
  return `${plural(v.length, word)}: ${names.slice(0, MAX_LISTED).join(", ")}${names.length > MAX_LISTED ? ` +${names.length - MAX_LISTED} more` : ""}`;
};

/** A choice's stored value in words ("header-jwt" is "Header jwt"). */
const choiceWords = (v: string) => v.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** A setting's value in one plain line: On/Off, a choice in words, a list as "N items: a, b, c +N more", an object as its key fields, "Not set" when empty. `choices` is the setting's declared `values`: only a value picked from them is reworded. */
function settingSummary(v: unknown, choices?: unknown[]): string {
  if (typeof v === "boolean") return v ? "On" : "Off";
  if (isEmpty(v)) return "Not set";
  if (typeof v === "string" && choices?.includes(v)) return choiceWords(v);
  if (Array.isArray(v)) return listText(v, "item");
  if (v && typeof v === "object") {
    const filled = Object.entries(v).filter(([, x]) => !isEmpty(x));
    // { apps: [...] }: the one list is the value.
    if (filled.length === 1 && Array.isArray(filled[0]![1])) return listText(filled[0]![1], noun(filled[0]![0]));
    const parts = Object.entries(v)
      .filter(([, x]) => !isEmpty(x))
      .map(([k, x]) => (Array.isArray(x) ? plural(x.length, noun(k)) : x && typeof x === "object" ? plural(Object.keys(x).length, noun(k)) : `${k.replace(/_/g, " ")}: ${typeof x === "boolean" ? (x ? "on" : "off") : String(x)}`));
    if (!parts.length) return "Not set";
    return parts.slice(0, MAX_LISTED).join(", ") + (parts.length > MAX_LISTED ? ` +${parts.length - MAX_LISTED} more` : "");
  }
  return String(v);
}


/** A row's title: the declaration's, else its key in words ("app_login" is "App login"). */
export const rowTitle = (r: Pick<SettingRow, "key" | "decl">) => r.decl?.title ?? r.key.replace(/^setting:/, "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** What a row holds now: its value, or its default while it has none. */
export const effective = (r: Pick<SettingRow, "value" | "default">) => r.value ?? r.default;

/** The text a value shows as in a change line: Off/On, "Not set", a list in words. */
export const valueText = (v: unknown, choices?: readonly unknown[], labels?: Record<string, string>) =>
  typeof v === "string" && labels?.[v] ? labels[v]! : settingSummary(v, choices ? [...choices] : undefined);
