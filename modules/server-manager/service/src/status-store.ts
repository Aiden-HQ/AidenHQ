// The service's own state dir (SERVERS_STATE_DIR, a volume at /data): the last readout per machine (one file, rewritten atomically), the due-slot records and known_hosts/. Nothing secret: a status row carries name, distro, counts, disk and times, never a key, address, user name or package list (spec §8).
import { jsonFile, type JsonFile } from "@aidenhq/sdk/json-file";

export interface StatusRow {
  name: string;
  distro: string | null;
  state: string;
  pending: number | null;
  security: number | null;
  security_known: boolean | null;
  reboot_needed: boolean | null;
  disk: { root_free_gb: number | null; boot_free_gb: number | null } | null;
  /** The host key the last read saw, when it changed (§10): what the page offers to re-pin, never an address or a key. */
  fingerprint?: string | null;
  updated_at: string | null;
}

export class StatusStore {
  private readonly file: JsonFile<Record<string, StatusRow>>;
  constructor(dir: string) {
    this.file = jsonFile(dir.endsWith(".json") ? dir : `${dir.replace(/\/+$/, "")}/status.json`, {}, { corrupt: "reset" });
  }
  all(): StatusRow[] {
    return Object.values(this.file.read()).sort((a, b) => a.name.localeCompare(b.name));
  }
  get(name: string): StatusRow | undefined {
    return this.file.read()[name];
  }
  /** Upsert one machine's readout; the file is replaced atomically (a torn file would lose every other machine's row). */
  put(row: StatusRow): void {
    this.file.update((rows) => { rows[row.name] = row; });
  }
}
