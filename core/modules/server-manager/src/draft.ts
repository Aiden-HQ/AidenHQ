// The owner's draft of the server list, as the Servers page sends it (`server_manager_config` with `edits.machines`): a list the module
// accepts comes back as the one settings change the Board's bar saves, a refused one with its problems and no change.
import { isMap } from "@aidenhq/core-sdk";
import { listProblems, withDefaults } from "../service/src/config.ts";

/** The positions of the saved entries the module refuses (a non-object, a bad field, a repeated name): never listed as servers. */
export function refusedAt(saved: unknown[]): number[] {
  const at = new Set(listProblems(saved).map((p) => /\[(\d+)\]/.exec(p.field)?.[1]).filter((x): x is string => x !== undefined).map(Number));
  return [...at].sort((a, b) => a - b);
}

/**
 * `savedList` is the saved setting's raw list, the revision the Board's save is based on. A saved entry the module refuses is not on the
 * page, so a whole-list save would drop it unseen: the draft is refused until `discardRefused` says the owner chose to remove them,
 * and each is then named in the changes.
 */
export function proposeMachines(draft: unknown, savedList: unknown, discardRefused = false): Record<string, unknown> {
  const problems = listProblems(draft);
  if (problems.length || !Array.isArray(draft)) return { problems, changes: [] };
  // A saved value that is no list at all is refused whole.
  const malformed = savedList != null && !Array.isArray(savedList);
  const raw = Array.isArray(savedList) ? savedList : [];
  const refused = new Set(refusedAt(raw));
  if ((refused.size || malformed) && !discardRefused) return { problems: listProblems(savedList), changes: [] };
  const saved = raw.flatMap((e, i) => (!refused.has(i) && isMap(e) ? [{ name: String(e.name), entry: e }] : []));
  const was = new Map(saved.map((m) => [m.name, JSON.stringify(withDefaults(m.entry))]));
  const entries = draft.filter(isMap);
  const names = entries.map((e) => String(e.name));
  const changes = [
    ...names.filter((n) => !was.has(n)).map((n) => `${n} added`),
    ...saved.filter((m) => !names.includes(m.name)).map((m) => `${m.name} removed`),
    ...entries.filter((e) => was.has(String(e.name)) && JSON.stringify(withDefaults(e)) !== was.get(String(e.name))).map((e) => `${String(e.name)} changed`),
    ...(malformed ? ["the saved list removed (it was refused)"] : []),
    ...[...refused].map((i) => `${isMap(raw[i]) && typeof raw[i].name === "string" && raw[i].name ? raw[i].name : `entry ${i + 1}`} removed (it was refused)`),
  ];
  return { problems: [], changes, _aidenhq: { settings_change: changes.length ? [{ kind: "setting", key: "servers_machines", value: draft }] : [] } };
}
