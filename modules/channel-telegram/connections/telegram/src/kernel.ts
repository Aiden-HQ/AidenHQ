// The kernel's channel routes (spec §2.5), with this module's own token (its connection's service key). This channel holds no
// Paperclip key: owner messages, decisions and reads all go through the kernel, which stamps them as this channel's.
import { channelClient, type OwnerMessage } from "@aidenhq/sdk/channel-client";
import { KernelError, kernelClient as baseClient } from "@aidenhq/sdk/kernel-client";

export function kernelClient(url: string, token: string, warn: (msg: string, f?: Record<string, unknown>) => void, fetcher: typeof fetch = fetch) {
  const base = baseClient(url, token, { timeoutMs: 30_000, fetcher });
  // The owner is waiting on each tap: a decision the kernel couldn't take is answered in words (a 502 keeps the token), a refusal throws.
  const routes = channelClient(base, { connection: "telegram", retry: "owner", warn });
  const { call, read } = base;
  return {
    ...routes,
    // A KernelError, so the poll can tell a refusal for good (400/404/422: the update is skipped) from one worth retrying.
    ownerMessage: async (m: OwnerMessage): Promise<{ task: { id: string; identifier: string } }> => {
      try {
        return (await routes.ownerMessage(m))!; // the owner policy throws rather than return nothing
      } catch (e) {
        const status = (e as { status?: unknown }).status;
        throw typeof status === "number" ? new KernelError(status, (e as Error).message) : e;
      }
    },
    stop: async (task: string): Promise<{ stopped: number }> => call("POST", "/v1/channel/stop", { task }),
    openTasks: async (): Promise<any> => call("GET", "/v1/tasks/state?open=1"),
    /** One task's state (role kernel.flow-read): `kind` working, or `reason` job_queued / job_held, while its run is live. */
    taskState: async (id: string): Promise<{ tasks: { kind: string; reason: string }[] }> => call("GET", `/v1/tasks/state?ids=${encodeURIComponent(id)}`),
    read,
  };
}
export type Kernel = ReturnType<typeof kernelClient>;
