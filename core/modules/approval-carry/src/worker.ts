import { defineModule, text } from "@aidenhq/core-sdk";
import page from "./page.html" with { type: "text" };
import { DECLARED, approvalCarryTools } from "./tools.ts";
import { onCore, onDue, onGithub, onOwn } from "./subscriber.ts";
import { validate } from "./settings.ts";

export default defineModule({
  tools: { approval_carry: approvalCarryTools },
  hooks: {
    tools: () => DECLARED,
    // `hook:validate`: the module's own check of a settings save from any path.
    validate: (input: unknown) => {
      const settings = typeof input === "object" && input !== null && "settings" in input && typeof input.settings === "object" && input.settings !== null ? input.settings : {};
      const raw = Reflect.get(settings, "approval_carry");
      const errors = raw === undefined || raw === null ? [] : validate(raw).map((message) => ({ field: "approval_carry", message: text(message) }));
      return errors.length ? { ok: false, errors } : { ok: true };
    },
  },
  ops: {
    // `page:approval-carry`, the board's page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "approval-carry") throw new Error(`approval-carry has no page ${rest}`);
      return { contents: [{ uri: "ui://approval-carry/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    subscriber: (rest, input, ctx) => {
      if (rest === "approval-carry.on_github") return onGithub(input, ctx);
      if (rest === "approval-carry.on_core") return onCore(input, ctx);
      if (rest === "approval-carry.on_own") return onOwn(input, ctx);
      if (rest === "approval-carry.on_due") return onDue(input, ctx);
      throw new Error(`approval-carry has no subscriber ${rest}`);
    },
  },
});
