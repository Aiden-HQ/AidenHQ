import type { Manifest } from "@aidenhq/core-sdk";

// A setup flow's `action` step ([R:core.writes-through-executor]): the owner presses it in their own session, and the
// step's `op: setup:<connection>.<tool>` names one of that module's declared write tools. The Board files it as an owner
// write (`setupPort.run`), so it goes through the same record, render check and executor as every vendor write. An
// agent's call is refused before anything is recorded, and the executor refuses to run the tool for any write that is
// not the owner's.

const OP = /^setup:([a-z][a-z0-9_-]*)\.([a-z][a-z0-9_]*)$/;

/** Whether a tool is a setup action's: only an owner write ever runs it. */
export function ownerOnly(m: { manifest: Pick<Manifest, "setup_flows"> }, connection: string, tool: string): boolean {
  return (m.manifest.setup_flows ?? []).some((f) => f.steps.some((s) => s.kind === "action" && s.op === `setup:${connection}.${tool}`));
}

/** The write tool an action step presses: its op names one of the module's own connections and a write tool of it. A step whose op names no such tool is the module's own worker op. */
export function ownerAction(manifest: Pick<Manifest, "connections" | "setup_flows">, flow: string, step: string): { connection: string; tool: string } | undefined {
  const s = manifest.setup_flows?.find((f) => f.id === flow)?.steps.find((x) => x.id === step);
  const op = s?.kind === "action" && s.op ? OP.exec(s.op) : null;
  const connection = op?.[1] ?? "";
  const tool = op?.[2] ?? "";
  return manifest.connections?.[connection]?.tools.write.includes(tool) ? { connection, tool } : undefined;
}
