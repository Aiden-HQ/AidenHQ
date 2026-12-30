// A settings change in the owner's words, written once when an agent files it and bound into the request, so the card, a
// phone's notice and the AI reviewer all read the same: what each subject is called and what happens to it, never its key or id.
import { z } from "zod";
import { type ChangeWords, HIDDEN_CHARS, outline, plainWords as words, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import type { Catalog } from "./catalog.ts";

const VALUE_MAX = 500;

const List = z.array(z.union([z.string(), z.number()]));
/** What the change does to the value: a list's gains and losses when what stays keeps its order and the new ones come last, else the old and new values. */
function moved(before: unknown, after: unknown): string {
  const b = List.safeParse(before ?? []).data;
  const a = List.safeParse(after ?? []).data;
  const lines = a && b ? [...a.filter((x) => !b.includes(x)).map((x) => `Add ${x}`), ...b.filter((x) => !a.includes(x)).map((x) => `Remove ${x}`)] : [];
  const grown = a && b && JSON.stringify(a) === JSON.stringify([...b.filter((x) => a.includes(x)), ...a.filter((x) => !b.includes(x))]);
  if (lines.length && grown) return lines.join("\n");
  const [was, now] = [outline(before), outline(after)];
  return was.includes("\n") || now.includes("\n") ? `From:\n${was}\nTo:\n${now}` : `${was} → ${now}`;
}

export const Effective = z.array(z.object({ key: z.string(), before: z.unknown(), after: z.unknown() }));
type Effective = z.infer<typeof Effective>[number];
// Structured data read as lines loses its exact keys and types; a list item never holds a line break (the save refuses it).
const exact = (v: unknown): boolean => typeof v !== "object" || v === null || (Array.isArray(v) && v.every((x) => typeof x !== "object"));
type Said = { title: string; label: string; value: string; doc?: string | undefined };

function say(e: Effective, called: Map<string, string>, catalog: Catalog): Said {
  const [kind = "", id = "", rest = ""] = e.key.split(":");
  const value = moved(e.before, e.after);
  const field = words(rest).toLowerCase();
  const turn = (on: boolean, name: string): Said => ({ title: `Turn ${on ? "on" : "off"} ${name}?`, label: name, value: on ? "Turn on" : "Turn off" });
  switch (kind) {
    case "setting": {
      const d = catalog.decl(id)?.decl;
      const name = d?.title ?? words(id);
      return { title: `Change “${name}”?`, label: name, value, doc: d?.doc };
    }
    case "module": {
      const On = z.object({ on: z.boolean(), source: z.unknown() }).catch({ on: false, source: undefined });
      const [was, now] = [On.parse(e.before), On.parse(e.after)];
      const name = `the ${words(id)} module`;
      // Code that changes with the switch is part of what is decided.
      const code = JSON.stringify(was.source ?? null) === JSON.stringify(now.source ?? null) ? "" : `\nCode:\n${moved(was.source, now.source)}`;
      if (was.on === now.on) return { title: `Change the code ${name} runs?`, label: words(id), value };
      const t = turn(now.on, name);
      return { ...t, value: `${t.value}${code}` };
    }
    case "agent": {
      const name = called.get(id) ?? "an agent";
      return rest === "enabled" ? turn(e.after === true, name) : { title: `Change ${name}'s ${field}?`, label: `${words(name)}: ${field}`, value };
    }
    case "grant": {
      const name = called.get(id) ?? "an agent";
      return { title: `Change what ${name} can do in ${words(rest)}?`, label: `${words(name)} in ${words(rest)}`, value };
    }
    case "schedule": {
      const name = called.get(id) ?? "a routine";
      if (rest !== "paused") return { title: `Change “${name}”?`, label: `${words(name)}: ${field}`, value };
      return { title: `${e.after === true ? "Pause" : "Resume"} “${name}”?`, label: name, value: e.after === true ? "Pause" : "Resume" };
    }
    default:
      return { title: `Change ${words(e.key)}?`, label: words(e.key), value };
  }
}

export async function sayChange(tx: Tx, ws: WorkspaceId, effective: Effective[], catalog: Catalog, quote?: string): Promise<ChangeWords> {
  const ids = [...new Set(effective.flatMap((e) => (/^(agent|grant|schedule):/.test(e.key) ? [e.key.split(":")[1] ?? ""] : [])))];
  const { rows } = ids.length
    ? await tx.query("select id::text as id, name from core.agents where workspace_id = $1 and id::text = any($2) union all select id::text, task_template->>'title' from core.schedules where workspace_id = $1 and id::text = any($2)", [ws, ids])
    : { rows: [] };
  const called = new Map(z.array(z.object({ id: z.string(), name: z.string().nullable() })).parse(rows).flatMap((r): [string, string][] => (r.name ? [[r.id, r.name]] : [])));
  const said = effective.map((e) => say(e, called, catalog));
  const only = said.length === 1 ? said[0] : undefined;
  const title = only?.title ?? `Make ${said.length} settings changes?`;
  const row = (label: string, value: string, whole = true) => {
    const cut = value.length > VALUE_MAX;
    return { label, value: cut ? `${value.slice(0, VALUE_MAX)}…` : value, whole: whole && !cut && !HIDDEN_CHARS.test(`${title}${label}${value}`) };
  };
  // A module's switch is words of its own; its pinned code is not.
  const plain = (e: Effective) => (exact(e.before) && exact(e.after)) || (e.key.startsWith("module:") && !/\bsource\b/.test(JSON.stringify([e.before, e.after])));
  return {
    title,
    rows: [...said.map((s) => row(only ? "Change" : s.label, s.value, effective.every((e) => plain(e) && outline(e.before) !== outline(e.after)))), ...said.flatMap((s) => (s.doc ? [row(only ? "What it is" : `What “${s.label}” is`, s.doc)] : [])), ...(quote ? [row("You asked", quote)] : [])],
  };
}
