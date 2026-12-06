import { defineModule } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Every Atlassian call is pinned to the site the owner chose: a tool that takes `cloudId` gets the site's address
// (Atlassian's tools take a site URL there), whatever the agent passed, so an account in several sites reaches only this one.
export default defineModule({
  hooks: {
    args: (input) => {
      if (!isMap(input) || !isMap(input.args) || !Object.hasOwn(input.args, "cloudId")) return {};
      const site = isMap(input.settings) ? input.settings.jira_site : undefined;
      if (typeof site !== "string" || !site) return { refuse: "Jira's Atlassian site isn't set: the owner sets it in Settings (Jira and Confluence)" };
      return { args: { ...input.args, cloudId: site } };
    },
  },
});
