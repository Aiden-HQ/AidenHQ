import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// The legacy read-verb lint (scripts/verify-security.sh): every tool a vendor MCP connection tags `read` reads like a read
// (the connection's own tools are written by the module, not passed through from a vendor).
// A name passes when its first word (split on `_` and `-` and camelCase, vendor prefix words stripped) is a reading verb,
// or it is in the reviewed exceptions below. Add an exception only after reading the tool.
const modules = new URL("../../modules/", import.meta.url).pathname;
const PREFIX = ["slack", "primer", "grafana", "github", "notion", "gmail", "drive", "calendar", "outlook", "onedrive", "telegram", "whatsapp", "linear", "jira"];
const READS = /^(get|list|read|search|query|find|lookup|fetch|describe|show|check|analyze|diff|download|export|discover|whoami|resolve)$/;
const GRAFANA = ["alerting_rules_read", "alerting_silences_read", "generate_deeplink", "render_grafana_app", "suggest_loki_alloy_label_config", "user_info", "validate_provisioning_file"];
const EXCEPTIONS: Record<string, string[]> = {
  clickhouse: ["run_select_query"],
  glean: ["employee_search", "meeting_lookup", "code_search", "chat", "user_activity", "memory_schema"],
  grafana: GRAFANA,
  mcp_grafana: GRAFANA,
  github_official: ["issue_read", "pull_request_read"],
  hubspot: ["tool_guidance"],
  primer: ["primer_record_changes", "primer_widget_get"],
  jira: ["atlassianUserInfo"],
  lightdash: ["grep_fields", "run_metric_query", "render_chart"],
  linear: ["extract_images"],
  notion: ["notion-ai-search", "notion-connector-search", "notion-memory-search", "notion-view-version", "notion-wait-session", "notion-calendar-list-calendars", "notion-calendar-list-events", "notion-calendar-list-coworkers-events", "notion-calendar-list-contacts", "notion-calendar-list-calendar-resources"],
};

const Manifest = z.object({ connections: z.record(z.string(), z.object({ transport: z.object({ kind: z.string() }).loose().optional(), tools: z.object({ read: z.array(z.string()).optional() }).loose().optional() }).loose()).optional() }).loose();

test("every read tag of every vendor MCP connection is a reading verb or a reviewed exception", () => {
  const bad: string[] = [];
  let checked = 0;
  for (const m of readdirSync(modules)) {
    let text: string;
    try {
      text = readFileSync(join(modules, m, "manifest.yaml"), "utf8");
    } catch {
      continue;
    }
    for (const [conn, def] of Object.entries(Manifest.parse(Bun.YAML.parse(text)).connections ?? {})) {
      if (def.transport?.kind !== "mcp") continue;
      for (const tool of def.tools?.read ?? []) {
        checked += 1;
        const words = tool.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_-]/).filter((w) => !PREFIX.includes(w));
        if (conn.endsWith("grafana") && /exec|patch|handler|sql|investigation|assistant|gcx/i.test(tool)) bad.push(`${conn}.${tool} (a refused family)`);
        if (!READS.test(words[0] ?? "") && !(EXCEPTIONS[conn] ?? []).includes(tool)) bad.push(`${conn}.${tool}`);
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
  expect(bad).toEqual([]);
});
