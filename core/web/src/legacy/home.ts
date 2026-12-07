// Types the web reads from the legacy board server's home.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type TaskRef = { identifier: string; title: string };

/**
 * A row's task as the detail drawer shows it: when it was filed, its labels, project (id) and open parent, the agent holding
 * it, and where it came from. `source` is the description's `## Source` block (Intake's and the meeting notes' format):
 * its `Type:`, its `Permalink:`/`Link:` address (http(s) only) and every other `Key: value` line in order. `reason` and
 * `suggested` are its `## Reason` and `## Suggested action`; a description without a Source block gives its opening as `body`.
 */
export type About = {
  created: string;
  labels: string[];
  project: string | null;
  parent: TaskRef | null;
  holder: string | null;
  source: { type: string | null; url: string | null; fields: [string, string][] } | null;
  reason?: string;
  suggested?: string;
  body?: string;
};

