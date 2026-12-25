// Settings › System › Board access on the kernel's Board API: the vault's tailnet auth key, written once and never read back.
import { api } from "./kernel";

export const accessApi = {
  tailnetKey: () => api("GET /api/access/tailnet-key"),
  saveTailnetKey: (key: string) => api("POST /api/access/tailnet-key", { input: { key } }),
};
