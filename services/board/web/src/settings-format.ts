// Settings in the owner's words: a schedule's cron as "weekdays 8:45 AM", a model id as its short name, a change as the exact
// instance.yaml lines it asks for. Pure, so it is tested without a browser (test/settings-format.test.ts).
import { hasBounds } from "../../src/number-setting";
import { describeCron } from "../../src/schedule";
import { clockFormat } from "./time-format.js";
import type { AgentSettings, SettingChange, SettingRow } from "./types.js";

const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/** A cron line in plain words, in the owner's clock format (describeCron). */
export const cronText = (cron: string) => describeCron(cron, clockFormat());

/** "openrouter/~deepseek/deepseek-flash-latest" → "deepseek-flash": the part a person recognizes. */
export const modelShort = (id: string) => (id ? id.split("/").at(-1)!.replace(/^~/, "").replace(/-latest$/, "") : "");

/** When an agent wakes, in a few words: its heartbeat and its routines' schedules, the rest as "+N". */
export function wakeText(a: AgentSettings): { text: string; full: string[] } {
  const parts: { text: string; raw: string }[] = [];
  if (a.heartbeatHours) parts.push({ text: `every ${a.heartbeatHours}h`, raw: "heartbeat" });
  for (const r of a.routines.filter((x) => !x.key.startsWith("heartbeat-")))
    for (const s of r.schedules) parts.push({ text: cronText(s.cron), raw: `${r.title}: ${s.cron}${s.timezone ? ` (${s.timezone})` : ""}` });
  if (!parts.length) return { text: a.routines.some((r) => r.webhook) ? "on an event" : "when asked", full: [] };
  const shown = [...new Set(parts.map((p) => p.text))];
  return { text: shown.length > 2 ? `${shown.slice(0, 2).join(", ")} +${shown.length - 2}` : shown.join(", "), full: parts.map((p) => `${p.text}  (${p.raw})`) };
}

/** A value as YAML would write it, for the preview (the board writes the real lines with a YAML library). */
export function yamlValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "(not set)";
  if (Array.isArray(v)) return `[${v.map(yamlValue).join(", ")}]`;
  if (v && typeof v === "object") return `{ ${Object.entries(v).map(([k, x]) => `${k}: ${yamlValue(x)}`).join(", ")} }`;
  if (typeof v === "string") return JSON.stringify(v);
  return String(v);
}

const MAX_LISTED = 3;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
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

/** A setting's short title: its declared `title`, else its key in words ("app_login" is "App login"). Never its help text. */
export const settingTitle = (s: Pick<SettingRow, "key" | "title">) => s.title ?? s.key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** A choice's stored value in words ("header-jwt" is "Header jwt"). */
const choiceWords = (v: string) => v.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** A setting's value in one plain line: On/Off, a choice in words, a list as "N items: a, b, c +N more", an object as its key fields, "Not set" when empty. `choices` is the setting's declared `values`: only a value picked from them is reworded. */
export function settingSummary(v: unknown, choices?: unknown[]): string {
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

/** Whether a setting's summary leaves part of its value out: a list cut short, or a list of objects shown by name only. */
export function settingOmitted(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > MAX_LISTED || v.some((x) => x !== null && typeof x === "object");
  if (v && typeof v === "object") {
    const filled = Object.entries(v).filter(([, x]) => !isEmpty(x));
    // { apps: [...] }: the one list is the value.
    if (filled.length === 1 && Array.isArray(filled[0]![1])) return settingOmitted(filled[0]![1]);
    return filled.length > MAX_LISTED || filled.some(([, x]) => Array.isArray(x) || (x !== null && typeof x === "object"));
  }
  return false;
}

/** What a value shows as on the page. */
export const shown = (v: unknown) => (v === null || v === undefined || v === "" ? "not set" : Array.isArray(v) ? (v.length ? v.join(", ") : "none") : typeof v === "object" ? JSON.stringify(v) : String(v));

/** The preview lines of a change: where in instance.yaml, what it was, what it becomes. */
export function changeLines(ch: SettingChange, was: unknown): { path: string; from: string; to: string } {
  if (ch.kind === "setting") return { path: `settings.${ch.key}`, from: yamlValue(was), to: yamlValue(ch.value) };
  if (ch.kind === "module") return { path: "modules", from: ch.on ? "(without it)" : `(with ${ch.name})`, to: ch.on ? `+ ${ch.name}` : `- ${ch.name}` };
  if (ch.kind === "routine") return { path: `overrides.routines.${ch.routine}.${ch.field}`, from: yamlValue(was), to: yamlValue(ch.value) };
  if (ch.kind === "agent") return { path: `overrides.agents.${ch.agent}.${ch.field}`, from: yamlValue(was), to: yamlValue(ch.value) };
  if (ch.kind === "pin") return { path: `modules.${ch.name}`, from: yamlValue(was), to: ch.sha ?? "(follows its marketplace)" };
  if (ch.kind === "grants") return { path: `overrides.agents.${ch.agent}.connections.${ch.connection}`, from: yamlValue(was), to: ch.tools === null ? "(the module's)" : yamlValue(ch.tools) };
  if (ch.kind === "marketplace") return { path: `marketplaces.${ch.name}`, from: yamlValue(was), to: ch.op };
  if (ch.kind === "share") return { path: `${ch.repo} ${ch.ref}`, from: ch.base.slice(0, 12), to: `+ ${ch.module}/` };
  if (ch.kind === "unfork") return { path: `overrides.agents.${ch.agent}.handbook_fork`, from: "(own copy)", to: "(the module's handbook)" };
  return { path: ch.kind === "rules" ? `agents/${ch.agent}.md` : `agents/${ch.agent}/AGENTS.md`, from: yamlValue(was), to: ch.text.slice(0, 80) };
}


/**
 * Whether a row is a number: its own value or default is one, or its declaration bounds it (`min`/`max`/`whole`/`exclusiveMin`).
 * The declaration counts too, so a bounded number with no default and no value is still a number input that parses as one
 * (a marketplace module may declare one), never a text field whose "5" would reach compile as a string.
 */
export const isNumberSetting = (s: SettingRow) => typeof (s.default ?? s.value) === "number" || hasBounds(s);

/** A setting row's value as the change sends it: the input's text back to the setting's type. */
export function parseInput(s: SettingRow, text: string): unknown {
  const like = s.default ?? s.value;
  if (isNumberSetting(s)) return Number(text);
  if (Array.isArray(like)) return text.split(",").map((x) => x.trim()).filter(Boolean);
  if (typeof like === "boolean") return text === "true";
  return text.trim();
}
