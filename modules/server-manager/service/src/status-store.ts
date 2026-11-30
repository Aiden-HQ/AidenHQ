// The service's own state dir (SERVERS_STATE_DIR, a volume at /data): the last readout per machine (one file, rewritten atomically), the due-slot records and known_hosts/. Nothing secret: a status row carries name, distro, counts, disk and times, never a key, address, user name or package list (spec §8).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
  private readonly file: string;
  private rows: Record<string, StatusRow> = {};
  constructor(dir: string) {
    this.file = dir.endsWith(".json") ? dir : `${dir.replace(/\/+$/, "")}/status.json`;
    mkdirSync(dirname(this.file), { recursive: true });
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8"));
      if (v && typeof v === "object" && !Array.isArray(v)) this.rows = v as Record<string, StatusRow>;
    } catch {
      this.rows = {};
    }
  }
  all(): StatusRow[] {
    return Object.values(this.rows).sort((a, b) => a.name.localeCompare(b.name));
  }
  get(name: string): StatusRow | undefined {
    return this.rows[name];
  }
  /** Upsert one machine's readout and write the file atomically (a torn file would lose every other machine's row). */
  put(row: StatusRow): void {
    this.rows[row.name] = row;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.rows, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  remove(name: string): void {
    if (!(name in this.rows)) return;
    delete this.rows[name];
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.rows, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
