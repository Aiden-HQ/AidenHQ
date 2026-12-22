// Speech on the Board contract: whether it can run, dictation and reading aloud, and choosing this server.
import { api, type C, type Of } from "./kernel";
import { settingsApi } from "./kernel-settings";

export type SpeechState = Of<typeof C.SpeechState>;

export const speechApi = {
  state: () => api("GET /api/speech"),
  transcribe: (audio: string, mime: string, engine: SpeechState["engine"]) => api("POST /api/speech/transcribe", { input: { audio, mime, engine }, timeoutMs: 210_000 }),
  say: (text: string) => api("POST /api/speech/say", { input: { text }, timeoutMs: 120_000 }),
  /** Sets the Speech setting to On this server, on the revision it has now. */
  async useServer() {
    const row = (await settingsApi.read("core")).rows.find((r) => r.key === "setting:speech");
    if (!row) throw new Error("Speech can't be changed here. Change it under Settings.");
    await settingsApi.save([{ subject: row.subject, value: "server", base: row.rev }]);
  },
};
