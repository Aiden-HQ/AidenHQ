// The option catalog (catalog.json): every ready-made reviewer a repo review may tick, by lens and mode, with the stack it needs
// (`when`: path globs over the repo's files). The recipe reads the same file's shape (recipe/catalog.ts); this reads it to offer
// an option and to say why one cannot run on a repo.
import { globRe } from "../recipe/review-checklist.ts";
import { detect, loadCatalog, type Mode, type Option } from "../recipe/catalog.ts";
import raw from "../catalog.json" with { type: "json" };

export const CATALOG: Option[] = loadCatalog(JSON.stringify(raw));
export { detect };
export type { Mode, Option };

/** A model option's own default model and effort (catalog.json's `model` and `effort`), when it names them. */
export function modelOf(o: Option): { model?: string; effort?: string } {
  const entries: unknown[] = raw;
  const e = entries.find((x) => typeof x === "object" && x !== null && Reflect.get(x, "id") === o.id);
  const pick = (k: string) => { const v = typeof e === "object" && e !== null ? Reflect.get(e, k) : undefined; return typeof v === "string" ? v : undefined; };
  const model = pick("model"), effort = pick("effort");
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** Why an option cannot run on a repo's paths in `mode`, in the owner's words; undefined when it can. */
export function whyNot(o: Option, paths: string[] | undefined, mode: Mode): string | undefined {
  if (o.unavailable) return o.unavailable;
  if (!o.modes.includes(mode)) return mode === "one_off" ? "Runs on pull requests only" : "Runs on whole-repo reviews only";
  // Without the repo's paths the stack cannot be checked: the option is offered.
  if (paths && o.when.length && !o.when.map(globRe).some((re) => paths.some((p) => re.test(p)))) return `Needs ${o.needs ?? "its stack"}`;
  return undefined;
}

/** What the board and the PR reviewer see of an option: its words, what it finds and what it costs. */
export const described = (o: Option) => ({ id: o.id, name: o.name, description: o.description, lens: o.lens, kind: o.kind, modes: o.modes, recommended: o.recommended, cost: o.cost, ...(o.needs ? { needs: o.needs } : {}), ...(o.unavailable ? { unavailable: o.unavailable } : {}) });
