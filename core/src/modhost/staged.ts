import { opParts } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { HostRefused, type HostFn } from "./workers.ts";

// `files.stage`: a file a module's own source run fetched from its vendor (a photo the owner sent), held under the
// module's key until the message it came with is replied (the `reply` effect's `files` attach it to the task and delete
// it). Only a bound source run stages, so the bytes come from the connection the kernel holds the credential for; the
// event names only the key. A key staged again (the same update redelivered) replaces its file; the retention pass drops
// what no reply took within a day.

export const STAGED_MAX = 10 * 1024 * 1024;
// A check input (`checks.input`) rides one worker frame (16 MiB) as a JSON string, which can grow six-fold escaped: 2 MiB always fits.
export const CHECK_INPUT_MAX = 2 * 1024 * 1024;
// The keys of `checks.input` files: only the kernel's own `checks.input` writes them, never a module's `files.stage`.
export const CHECK_INPUT_PREFIX = "check-input:";
const Stage = z.strictObject({
  key: z.string().regex(/^[\w:.-]{1,200}$/).refine((k) => !k.startsWith(CHECK_INPUT_PREFIX), `keys starting ${CHECK_INPUT_PREFIX} are a check input's`),
  // A file name as one plain line: no control characters, no path marks.
  name: z.string().regex(/^[^\x00-\x1f\x7f/\\]{1,200}$/),
  mime: z.string().regex(/^[\w.+-]{1,100}\/[\w.+-]{1,100}$/),
  data_base64: z.string().min(1),
});

export function stagedFns(d: { store: Store; ws: WorkspaceId }): Record<string, HostFn> {
  return {
    "files.stage": {
      args: Stage,
      declared: (m) => Object.keys(m.manifest.sources ?? {}).length > 0,
      async run(call, args) {
        const a = Stage.parse(args);
        if (call.ref || opParts(call.op)?.ns !== "source" || !call.bound) throw new HostRefused("only a module's own bound source run stages a file");
        const bytes = Buffer.from(a.data_base64, "base64");
        if (!bytes.length || bytes.length > STAGED_MAX) throw new HostRefused(`a staged file is 1 byte to ${STAGED_MAX} bytes`);
        await d.store.pool.query(
          `insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, $2, $3, $4, $5, $6)
           on conflict (workspace_id, module, key) do update set name = excluded.name, mime = excluded.mime, bytes = excluded.bytes, created_at = now()`,
          [d.ws, call.module.name, a.key, a.name, a.mime, bytes],
        );
        return { key: a.key };
      },
    },
  };
}
