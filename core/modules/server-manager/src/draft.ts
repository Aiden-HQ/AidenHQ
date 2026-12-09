// The owner's draft of the server list, as the Servers page sends it (`server_manager_config` with `edits.machines`): a list the module
// accepts comes back as the one settings change the Board's bar saves, a refused one with its problems and no change.
import { isMap } from "@aidenhq/core-sdk";
import { listProblems, withDefaults } from "../service/src/config.ts";

/** `savedList` is the saved setting's raw list, invalid entries included: the draft is judged against it, so an entry the validator now refuses can be removed or fixed from the page, and a removal is always named. */
export function proposeMachines(draft: unknown, savedList: unknown): Record<string, unknown> {
  const problems = listProblems(draft);
  if (problems.length || !Array.isArray(draft)) return { problems, changes: [] };
  const saved = (Array.isArray(savedList) ? savedList : []).flatMap((e, i) => (isMap(e) ? [{ name: typeof e.name === "string" && e.name ? e.name : `entry ${i + 1}`, entry: e }] : []));
  const was = new Map(saved.map((m) => [m.name, JSON.stringify(withDefaults(m.entry))]));
  const entries = draft.filter(isMap);
  const names = entries.map((e) => String(e.name));
  const changes = [
    ...names.filter((n) => !was.has(n)).map((n) => `${n} added`),
    ...saved.filter((m) => !names.includes(m.name)).map((m) => `${m.name} removed`),
    ...entries.filter((e) => was.has(String(e.name)) && JSON.stringify(withDefaults(e)) !== was.get(String(e.name))).map((e) => `${String(e.name)} changed`),
  ];
  return { problems: [], changes, _aidenhq: { settings_change: changes.length ? [{ kind: "setting", key: "servers_machines", value: draft }] : [] } };
}
