import { createHash } from "node:crypto";
import { z } from "zod";
import type { SharePort } from "../board/index.ts";
import { refuse, type Refusal } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Writes } from "../writes/index.ts";

// The Board's Share of a local module (docs/design/sharing.md), wired where the library hub and the GitHub module are named: the
// preview is the hub's `share_preview` (the kernel reads the pinned module and scans it) and the GitHub module's `publish_tip` (where it
// would land); Save reads the module again at the previewed commit and files the owner's own `publish_module` with those files.

const Findings = z.object({ file: z.string(), rule: z.string(), detail: z.string() });
const Export = z.union([
  z.object({ module: z.string(), sha: z.string(), findings: z.array(Findings) }),
  z.object({ module: z.string(), sha: z.string(), digest: z.string(), files: z.array(z.object({ path: z.string(), bytes: z.number(), text: z.string() })) }),
]);
const Tip = z.object({ tip: z.string().nullable(), removes: z.array(z.string()), conflict: z.string().nullable() });

type Read = { kind: string; result?: unknown; code?: string; why?: string; error?: string };
const said = (r: Read) => (r.kind === "refused" ? `${r.why ?? r.code ?? "refused"}` : r.error ?? r.why ?? r.kind);

export function sharePort(m: ModuleHost, writes: Pick<Writes, "ownerWrite">): SharePort {
  // Only the official hub and GitHub module may attest to the files and the destination: another module that claimed a connection's name first never does.
  const official = () => m.registry.ownerOf("library_hub")?.name === "library-hub" && m.registry.ownerOf("github")?.name === "github";
  const exported = async (module: string): Promise<z.infer<typeof Export> | Refusal> => {
    if (!official()) return refuse("not_wired", "the module library and GitHub modules aren't both running");
    const got: Read = await m.readOwner({ connection: "library_hub", tool: "share_preview", args: { module, whole: true } });
    if (got.kind !== "ok") return refuse("share_unreadable", said(got).slice(0, 300));
    const x = Export.safeParse(got.result);
    return x.success ? x.data : refuse("share_unreadable", "the module's export was not in the form expected");
  };
  return {
    async preview(_ws, a) {
      const x = await exported(a.module);
      if ("kind" in x) return x;
      const base = { module: a.module, repo: a.repo, ref: a.ref, source: x.sha };
      if ("findings" in x) return { ...base, base: "", digest: "", files: [], removes: [], findings: x.findings, conflict: null };
      const dest: Read = await m.readOwner({ connection: "github", tool: "publish_tip", args: { repo: a.repo, ref: a.ref, module: a.module, paths: x.files.map((f) => f.path), bytes: Buffer.byteLength(JSON.stringify(x.files.map((f) => ({ path: f.path, text: f.text })))) } });
      if (dest.kind !== "ok") return refuse("destination_unreadable", said(dest).slice(0, 300));
      const tip = Tip.safeParse(dest.result);
      if (!tip.success) return refuse("destination_unreadable", "GitHub's answer was not in the form expected");
      return { ...base, base: tip.data.tip ?? "", digest: x.digest, files: x.files, removes: tip.data.removes, findings: [], conflict: tip.data.conflict };
    },
    async publish(ws, user, a) {
      const x = await exported(a.module);
      if ("kind" in x) return x;
      if ("findings" in x) return refuse("share_blocked", "the module can't be shared as it is now: preview it again");
      if (x.sha !== a.source || x.digest !== a.digest) return refuse("changed", `${a.module} changed since the preview: preview it again`);
      // The same preview is the same write, so a second press settles on the first's outcome.
      const key = `share:${createHash("sha256").update(JSON.stringify([a.module, a.repo, a.ref, a.source, a.base, a.digest])).digest("hex")}`;
      const send = (k: string) => writes.ownerWrite(ws, { connection: "github", tool: "publish_module", args: { repo: a.repo, ref: a.ref, base: a.base, source: x.sha, module: a.module, files: x.files.map((f) => ({ path: f.path, text: f.text })) }, user, key: k });
      const first = await send(key);
      // A write still being sent, or delivered, is not sent again; one that failed or was refused before sending (a permission the owner has since fixed) is a new write for this fresh save.
      const r = first.kind === "ok" || first.kind === "unknown" || (first.kind === "refused" && first.code === "in_flight") ? first : await send(`${key}:${crypto.randomUUID()}`);
      if (r.kind === "refused") return refuse(r.code, r.why);
      if (r.kind === "failed") return refuse("publish_failed", r.error.slice(0, 300));
      if (r.kind === "unknown") return refuse("delivery_unknown", `GitHub may or may not hold the share: look at ${a.repo} before saving again`);
      return { commit: /"oid"\s*:\s*"([0-9a-f]{40})"/.exec(JSON.stringify(r.result))?.[1] ?? null };
    },
  };
}
