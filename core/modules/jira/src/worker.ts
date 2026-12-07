import { defineModule, sourceOps, type HostApi } from "@aidenhq/core-sdk";
import { jira } from "./source.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Every Atlassian call is pinned to the site the owner chose (legacy site.ts): a tool that takes `cloudId` gets the site's
// address (Atlassian's tools take a site URL there), whatever the caller passed, so an account in several sites reaches
// only this one.
async function pinSite(input: unknown, ctx: HostApi) {
  if (!isMap(input) || !isMap(input.args) || !Object.hasOwn(input.args, "cloudId")) return {};
  const got = await ctx.host("settings.read", { keys: ["jira_url"] });
  const site = isMap(got) && isMap(got.jira_url) ? got.jira_url.value : undefined;
  if (typeof site !== "string" || !site) return { refuse: "Jira's Atlassian site isn't set: the owner sets it in Settings (Jira and Confluence)" };
  return { args: { ...input.args, cloudId: site } };
}

export default defineModule({ ops: { source: sourceOps({ jira: jira() }) }, hooks: { args: pinSite } });
