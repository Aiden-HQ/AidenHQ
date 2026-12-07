import { describe, expect, test } from "bun:test";
import { bundledManifests, connectionsPlan, modulesDir } from "../../src/cutover/index.ts";

// The dry run's preview of what the tail carries, over the release's own manifests and names of the files legacy's vault holds.

const manifests = bundledManifests(modulesDir({})).manifests;
const plan = (files: string[], endpoints: Record<string, string> = {}) => connectionsPlan(manifests, { files, endpoints });
const lines = (files: string[], endpoints: Record<string, string> = {}) => plan(files, endpoints).map((p) => p.line);

describe("what the dry run says of each connection", () => {
  test("a sign-in made at the default address carries as it is; one made elsewhere saves its address as the setting", () => {
    expect(lines(["modules/connections/clickhouse/token.json"], { "modules/connections/clickhouse/token.json": "https://mcp.clickhouse.cloud/mcp" })).toEqual(["clickhouse (module clickhouse): carries its sign-in"]);
    expect(lines(["modules/connections/clickhouse/token.json"], { "modules/connections/clickhouse/token.json": "https://eu.mcp.clickhouse.cloud/mcp" })).toEqual(["clickhouse (module clickhouse): carries its sign-in; its address https://eu.mcp.clickhouse.cloud/mcp is saved as setting clickhouse_mcp_url"]);
  });

  test("an address the setting's own rules refuse is named, as the tail will name it", () => {
    const [p] = plan(["modules/connections/clickhouse/token.json"], { "modules/connections/clickhouse/token.json": "https://elsewhere.example/mcp" });
    expect(p).toMatchObject({ connection: "clickhouse", carried: false });
    expect(p?.line).toContain("not carried: its sign-in is for https://elsewhere.example/mcp, which setting clickhouse_mcp_url refuses");
  });

  test("Primer: a sign-in with its address carries both; an address alone carries only the address; with neither it is not listed", () => {
    const token = "modules/primer/token.json";
    expect(lines([token, "primer_mcp_url"], { [token]: "https://primer.example.com/mcp" })).toEqual(["primer (module primer): carries its sign-in; its address https://primer.example.com/mcp is saved as setting primer_mcp_url"]);
    expect(plan(["primer_mcp_url"])[0]).toMatchObject({ connection: "primer", carried: false });
    // Legacy's self-hosted Primer kept a connector token for a server only legacy ran: the release serves none, so there is nothing to carry it to.
    expect(plan(["primer_connector_token", "primer_service_key"]).filter((p) => p.connection === "primer")).toEqual([]);
  });

  test("Jira's site address from legacy's vault is named beside its sign-in, as the tail saves it", () => {
    expect(lines(["jira_url", "modules/connections/jira/token.json"], { "modules/connections/jira/token.json": "https://mcp.atlassian.com/v2/mcp?tools=all" })).toEqual(["jira (module jira): carries its sign-in; saves setting jira_url from legacy's vault"]);
  });

  test("a pasted key, and the files Slack and Google keep their sign-ins in", () => {
    const l = lines(["slack_live_bot_token", "modules/slack/workspaces.json", "modules/google/google_oauth.json"]);
    expect(l).toContain("slack_bot (module slack): carries its key");
    expect(l).toContain("slack (module slack): carries its sign-in");
    expect(l).toContain("google_workspace (module google): carries its sign-in");
  });

  test("a vault with nothing of a connection's lists nothing, and adapters are the updater's to plan", () => {
    expect(plan([])).toEqual([]);
    expect(plan(["telegram_tdlib_key", "telegram_api_id"]).filter((p) => p.connection.startsWith("telegram"))).toEqual([]);
  });
});
