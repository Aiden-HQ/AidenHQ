import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { mergeProfile, type Settings } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { GATE_MARKER } from "./finish.ts";

// Checkpoint code, like the rest of the cutover: an install that crossed before the import carried `owner/profile.md` (the owner's
// standing decisions) is repaired at its next start. The instance repository's profile is merged into the core's `owner_profile`
// through the settings path (the owner's own revision, undoable): per decision line, behind the decisions recorded since. It runs
// once, so a decision the owner later replaced is never put back; the mark is a `cutover.report` row of kind `repair`.

const SUBJECT = { kind: "setting", key: "owner_profile" } as const;

export type ProfileRepair = "not_cutover" | "done" | "added" | "refused" | "unreachable";

export async function repairOwnerProfile(d: {
  store: Store;
  settings: Settings;
  ws: WorkspaceId;
  /** The instance repository's `owner/profile.md` at its main: "" when it has none; throws when the repository cannot be read. */
  instanceProfile: () => Promise<string>;
  log: (message: string) => void;
}): Promise<ProfileRepair> {
  const q = (sql: string, params: unknown[]) => d.store.pool.query(sql, params);
  if ((await q("select 1 from cutover.report where workspace_id = $1 and kind = 'repair' and ref = 'owner_profile'", [d.ws])).rows.length) return "done";
  // The cutover's gate (opened by the tail) is what an install that crossed keeps for good; the import's run records may be gone.
  if (!(await q("select 1 from cutover.obligations where workspace_id = $1 and key = $2", [d.ws, GATE_MARKER])).rows.length) return "not_cutover";
  const mark = () => q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'repair', 'owner_profile', 'the instance profile is merged', 'tail') on conflict do nothing", [d.ws]);
  // A refusal is a `setting` row of the report, which the upgrade check files as a product issue; a later success clears it.
  const refused = async (why: string): Promise<ProfileRepair> => {
    d.log(`owner profile repair refused: ${why}`);
    await q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'setting', 'owner_profile', $2, 'tail') on conflict (workspace_id, kind, ref) do update set why = excluded.why, at = now()", [d.ws, `repair refused: ${why}`.slice(0, 500)]);
    return "refused";
  };
  let text: string;
  try {
    text = await d.instanceProfile();
  } catch (e) {
    d.log(`owner profile repair: the instance repository cannot be read yet (${e instanceof Error ? e.message : String(e)}); it is tried again at the next start`);
    return "unreachable";
  }
  const [cur] = await d.settings.read(d.ws, [SUBJECT]);
  const held = z.string().catch("").parse(cur?.value);
  const merged = mergeProfile(held, text);
  if (typeof merged !== "string") return await refused(merged.why);
  if (merged !== held) {
    const saved = await d.settings.save(d.ws, { changes: [{ subject: SUBJECT, value: merged, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "import" });
    if ("kind" in saved) return await refused(saved.why);
  }
  await q("delete from cutover.report where workspace_id = $1 and kind = 'setting' and ref = 'owner_profile' and starts_with(why, 'repair refused')", [d.ws]);
  await mark();
  return merged === held ? "done" : "added";
}
