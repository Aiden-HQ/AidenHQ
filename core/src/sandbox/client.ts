import { open, rm } from "node:fs/promises";
import { z } from "zod";
import { DiskView, ProgressFact, PutRun, RunResult, RunView } from "../../launcher/protocol.ts";

// The kernel's typed client of the launcher's control API (`core/launcher/api.ts`). Every answer is parsed with the
// shared protocol; a launcher that cannot be reached throws, and the reconciler tries again on its next tick.

export type LauncherClient = {
  runs(): Promise<RunView[]>;
  // `busy`: the launcher refused for now (503); `refused`: it never will for this spec (a 4xx), with its reason.
  put(id: string, body: PutRun): Promise<RunView | { busy: true } | { refused: string }>;
  // A file (a `Blob`) is streamed, never read whole.
  context(id: string, tar: Uint8Array<ArrayBuffer> | Blob): Promise<void>;
  // `stop` keeps the containers and the folder, `remove` keeps the folder, `purge` takes both.
  stop(id: string, gen: number, mode: "stop" | "remove" | "purge"): Promise<void>;
  // A runner removed only while it runs no job: false when it is running one (it keeps it).
  removeIdle(id: string, gen: number): Promise<boolean>;
  // `gen`: a session generation whose result is read from its folder if its container is gone.
  result(id: string, gen?: number): Promise<RunResult | undefined>;
  // At most `max` bytes: a larger file reads as absent, and is never buffered whole.
  file(id: string, path: string, max: number): Promise<Uint8Array | undefined>;
  // At most `max` bytes from `from` of a file, with the file's whole size: a bounded read, never buffered whole.
  read(id: string, path: string, from: number, max: number): Promise<{ data: Uint8Array; size: number } | undefined>;
  // Removes a tagged image; false when Docker keeps it because a container still uses it.
  removeImage(ref: string): Promise<boolean>;
  // Removes an agent's workspace volume; false when Docker keeps it because a container still mounts it.
  removeVolume(name: string): Promise<boolean>;
  // Drops a closed task's regenerable files (dependencies, caches, build output) from its volume, run on `image`.
  trimVolume(name: string, image: string): Promise<void>;
  // Empties the shared package cache when it holds more than `maxBytes`, run on `image`.
  capPackageCache(image: string, maxBytes: number): Promise<void>;
  // Free and total bytes of the disk the launcher's state and Docker's volumes sit on.
  disk(): Promise<DiskView>;
  // The same file streamed into `dest`: false when absent or larger than `max` (the partial file is removed).
  save(id: string, path: string, max: number, dest: string): Promise<boolean>;
  // Generation `gen`'s progress lines from byte `after` (whole lines; `next` is where to read on). A generation whose folder is gone
  // is an error, never an empty file: no verdict is read from missing evidence.
  progress(id: string, gen: number, after: number): Promise<{ lines: ProgressLine[]; next: number }>;
  // One bounded file written into a running session's own workspace at `.aidenhq/exports/<name>`.
  workspace(id: string, gen: number, name: string, data: Uint8Array<ArrayBuffer>): Promise<{ file: string; bytes: number }>;
  // Removes a file written there (`workspace`); a file already gone counts as removed.
  workspaceRemove(id: string, gen: number, name: string): Promise<void>;
};
/** One line of a runner's progress file: its time and the liveness fact it records (`ProgressFact`), or the runner's own words. */
type ProgressLine = z.infer<typeof ProgressLine>;
const ProgressLine = ProgressFact.extend({ at: z.string() });
const Progress = z.object({ lines: z.array(z.string()), next: z.number().int().nonnegative() });

const TIMEOUT_MS = 60_000;
// Past the launcher's own 10 minutes for a trim, so the launcher's answer (after it stopped the container) is what is read.
const TRIM_TIMEOUT_MS = 11 * 60_000;
const Problem = z.object({ error: z.string(), message: z.string().optional() });

export function launcherClient(o: { url: string; key(): string; fetchImpl?: typeof fetch }): LauncherClient {
  const base = o.url.replace(/\/$/, "");
  const call = async (method: string, path: string, body?: BodyInit, type?: string, timeoutMs = TIMEOUT_MS) => {
    const res = await (o.fetchImpl ?? fetch)(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${o.key()}`, ...(type ? { "content-type": type } : {}) },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res;
  };
  const fail = async (what: string, res: Response): Promise<never> => {
    const p = Problem.safeParse(await res.json().catch(() => undefined));
    throw new Error(`launcher: ${what} answered ${res.status}${p.success ? ` (${p.data.error}: ${p.data.message ?? ""})` : ""}`);
  };
  const path = (id: string) => `/runs/${encodeURIComponent(id)}`;
  return {
    async runs() {
      const res = await call("GET", "/runs");
      if (!res.ok) return fail("GET /runs", res);
      return RunView.array().parse(await res.json());
    },
    async put(id, body) {
      const res = await call("PUT", path(id), JSON.stringify(PutRun.parse(body)), "application/json");
      if (res.ok) return RunView.parse(await res.json());
      if (res.status === 503) return { busy: true };
      if (res.status >= 400 && res.status < 500) {
        const p = Problem.safeParse(await res.json().catch(() => undefined));
        return { refused: p.success ? `${p.data.error}: ${p.data.message ?? ""}` : `the launcher answered ${res.status}` };
      }
      return fail(`PUT /runs/${id}`, res);
    },
    async context(id, tar) {
      const res = await call("PUT", `${path(id)}/context`, tar, "application/x-tar");
      if (!res.ok) await fail(`PUT /runs/${id}/context`, res);
    },
    async stop(id, gen, mode) {
      const q = mode === "stop" ? "" : `&${mode}=1`;
      const res = await call("DELETE", `${path(id)}?gen=${gen}${q}`);
      if (!res.ok && res.status !== 404) await fail(`DELETE /runs/${id}`, res);
    },
    async removeIdle(id, gen) {
      const res = await call("DELETE", `${path(id)}?gen=${gen}&purge=1&idle=1`);
      if (res.status === 409) return false;
      if (!res.ok && res.status !== 404) await fail(`DELETE /runs/${id}`, res);
      return true;
    },
    async result(id, gen) {
      const res = await call("GET", `${path(id)}/result${gen === undefined ? "" : `?gen=${gen}`}`);
      if (res.status === 404) return undefined;
      if (!res.ok) return fail(`GET /runs/${id}/result`, res);
      return RunResult.parse(await res.json());
    },
    async progress(id, gen, after) {
      const res = await call("GET", `${path(id)}/progress?gen=${gen}&after=${after}`);
      if (!res.ok) return fail(`GET /runs/${id}/progress`, res);
      const p = Progress.parse(await res.json());
      const lines = p.lines.flatMap((l) => {
        try {
          const v = ProgressLine.safeParse(JSON.parse(l));
          return v.success ? [v.data] : [];
        } catch {
          // ignore: a line that isn't JSON is no step
          return [];
        }
      });
      return { lines, next: p.next };
    },
    async workspace(id, gen, name, data) {
      const res = await call("POST", `${path(id)}/workspace?gen=${gen}&name=${encodeURIComponent(name)}`, data, "application/x-ndjson", 120_000);
      if (!res.ok) return fail(`POST /runs/${id}/workspace`, res);
      return z.object({ file: z.string(), bytes: z.number().int().nonnegative() }).parse(await res.json());
    },
    async workspaceRemove(id, gen, name) {
      const res = await call("DELETE", `${path(id)}/workspace?gen=${gen}&name=${encodeURIComponent(name)}`);
      if (!res.ok && res.status !== 404) await fail(`DELETE /runs/${id}/workspace`, res);
    },
    async removeImage(ref) {
      const res = await call("DELETE", `/images/${encodeURIComponent(ref)}`);
      if (res.ok) return true;
      if (res.status === 409) return false;
      return fail(`DELETE /images/${ref}`, res);
    },
    async removeVolume(name) {
      const res = await call("DELETE", `/volumes/${encodeURIComponent(name)}`);
      if (res.ok) return true;
      if (res.status === 409) return false;
      return fail(`DELETE /volumes/${name}`, res);
    },
    async trimVolume(name, image) {
      const res = await call("POST", `/volumes/${encodeURIComponent(name)}/trim?image=${encodeURIComponent(image)}`, undefined, undefined, TRIM_TIMEOUT_MS);
      if (!res.ok) return fail(`POST /volumes/${name}/trim`, res);
    },
    async capPackageCache(image, maxBytes) {
      const res = await call("POST", `/pkg-cache/cap?image=${encodeURIComponent(image)}&max=${maxBytes}`, undefined, undefined, TRIM_TIMEOUT_MS);
      if (!res.ok) return fail("POST /pkg-cache/cap", res);
    },
    async disk() {
      const res = await call("GET", "/disk");
      if (!res.ok) return fail("GET /disk", res);
      return DiskView.parse(await res.json());
    },
    async save(id, rel, max, dest) {
      const res = await call("GET", `${path(id)}/files/${rel.split("/").map(encodeURIComponent).join("/")}`);
      if (res.status === 404) return false;
      if (!res.ok) return fail(`GET /runs/${id}/files`, res);
      const fh = await open(dest, "w", 0o600);
      let size = 0;
      try {
        if (res.body) {
          for await (const c of res.body) {
            size += c.byteLength;
            if (size > max) {
              await res.body.cancel().catch(() => undefined);
              break;
            }
            await fh.write(c);
          }
        }
      } finally {
        await fh.close();
      }
      if (size > max) await rm(dest, { force: true });
      return size <= max;
    },
    async file(id, rel, max) {
      const res = await call("GET", `${path(id)}/files/${rel.split("/").map(encodeURIComponent).join("/")}`);
      if (res.status === 404) return undefined;
      if (!res.ok) return fail(`GET /runs/${id}/files`, res);
      if (!res.body) return new Uint8Array();
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const c of res.body) {
        size += c.byteLength;
        if (size > max) {
          await res.body.cancel().catch(() => undefined);
          return undefined;
        }
        parts.push(c);
      }
      return new Uint8Array(Buffer.concat(parts));
    },
    async read(id, rel, from, max) {
      const res = await call("GET", `${path(id)}/files/${rel.split("/").map(encodeURIComponent).join("/")}?from=${from}&max=${max}`);
      if (res.status === 404) return undefined;
      if (!res.ok) return fail(`GET /runs/${id}/files`, res);
      // The launcher answers a ranged file with its whole size and at most `max` bytes; refuse a misbehaving one here. A
      // missing header is not a 0-byte file (`Number(null)` is 0): it fails the parse, as a malformed one does.
      const size = z.coerce.number().int().nonnegative().parse(res.headers.get("x-file-size") ?? undefined);
      const data = new Uint8Array(await res.arrayBuffer());
      if (data.byteLength > max) throw new Error(`launcher: ${rel} answered ${data.byteLength} bytes for a ${max}-byte read`);
      return { data, size };
    },
  };
}
