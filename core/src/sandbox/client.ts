import { open, rm } from "node:fs/promises";
import { z } from "zod";
import { PutRun, RunResult, RunView, ShellExec, ShellRun } from "../../launcher/protocol.ts";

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
  // Removes a tagged image; false when Docker keeps it because a container still uses it.
  removeImage(ref: string): Promise<boolean>;
  // One command in a running shell box; `not_running` while the box is not (yet) running that generation.
  shell(id: string, exec: ShellExec): Promise<ShellRun | { notRunning: string }>;
  // The same file streamed into `dest`: false when absent or larger than `max` (the partial file is removed).
  save(id: string, path: string, max: number, dest: string): Promise<boolean>;
};

const TIMEOUT_MS = 60_000;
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
    async shell(id, exec) {
      const res = await call("POST", `${path(id)}/shell`, JSON.stringify(ShellExec.parse(exec)), "application/json", exec.timeoutMs + 30_000);
      if (res.ok) return ShellRun.parse(await res.json());
      if (res.status === 409) {
        const p = Problem.safeParse(await res.json().catch(() => undefined));
        return { notRunning: p.success ? (p.data.message ?? p.data.error) : "not running" };
      }
      return fail(`POST /runs/${id}/shell`, res);
    },
    async removeImage(ref) {
      const res = await call("DELETE", `/images/${encodeURIComponent(ref)}`);
      if (res.ok) return true;
      if (res.status === 409) return false;
      return fail(`DELETE /images/${ref}`, res);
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
  };
}
