// The module's validate hook (module.yaml `validate:`): the kernel posts a settings change and a pasted/cleared key here before anything is saved (spec §7, §9): a whole settings.servers_machines list is checked entry by entry,
// and a clear of one servers_keys key is refused while a machine still names it (a clear can't be read back; the kernel fails closed when this hook can't be asked).
// A written key value is only shape-checked by the kernel; key material is never read, logged or echoed here, only a key's NAME in the list.
import { listProblems, savedUsersOfKey } from "./config.ts";

export interface ValidateInput {
  settings?: Record<string, unknown>;
  secret?: { name?: string };
  value?: string;
  key?: string;
}
export type FieldError = { field: string; message: string };
export type Validation = { ok: true } | { ok: false; errors: FieldError[] };

export const KEYS_SECRET = "servers_keys";

export function validate(input: ValidateInput, saved?: string): Validation {
  const errors: FieldError[] = [];
  const machines = input.settings && "servers_machines" in input.settings ? input.settings.servers_machines : undefined;
  if (input.settings && "servers_machines" in input.settings) for (const p of listProblems(machines)) errors.push({ field: p.field, message: p.message });
  // A clear of one key (no value) is refused while a machine still names it; a whole-map paste is the kernel's. The kernel sends no settings with a clear, so machines come from the saved list, never an absent field
  // (treating "no settings" as "no machines" would let a key still in use be cleared).
  if (input.secret?.name === KEYS_SECRET && input.key !== undefined && input.value === undefined) {
    // Every saved entry naming the key counts, valid or not: dropping the key first would leave the owner unable to fix a bad port (the value can't be read back).
    const used = Array.isArray(machines)
      ? savedUsersOfKey(JSON.stringify(machines), input.key)
      : savedUsersOfKey(saved, input.key);
    if (used.length) errors.push({ field: "servers_keys", message: `the key ${input.key} is still used by ${used.join(", ")}: change ${used.length === 1 ? "that machine's key" : "those machines' keys"} first` });
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}
