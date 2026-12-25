import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({ tools: { chat: { send: () => ({ ok: true }) } } });
