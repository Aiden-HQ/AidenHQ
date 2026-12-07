import { z } from "@aidenhq/core-sdk";
import { Refused } from "./client.ts";
import { read, write, type Read, type Write } from "./tool.ts";

// The Maintainer's tools: declared with their schemas, and refusing until the Maintainer's own port lands with the
// maintained repos and their trusted roles (one copy of those rules, there).

const WAITING = "the Maintainer's repo rules (maintained repos and trusted roles) land with the Maintainer's port: this tool refuses until then";
const refuse = async (): Promise<never> => {
  throw new Refused(WAITING);
};

const repo = z.string().min(1).max(200).describe("owner/repo, one of the maintained repos");
const issue = z.number().int().min(1).describe("the issue number on that repo");

export const maintainerReads: Record<string, Read> = {
  github_issue_list: read("Open issues on a maintained repo carrying a label, with the repo's rules and each label's trust. Waits for the Maintainer's port.", z.object({ repo, label: z.string().min(1).max(100).optional() }), refuse),
  github_label_events: read("One maintained repo issue's label events with their trust. Waits for the Maintainer's port.", z.object({ repo, number: issue, label: z.string().min(1).max(100).optional() }), refuse),
  github_decision_comment: read("One comment on a maintained repo's needs-decision issue, with whether a trusted collaborator wrote it. Waits for the Maintainer's port.", z.object({ repo, number: issue, comment: z.number().int().min(1) }), refuse),
  github_repo_tree: read("A maintained repo's file list at a ref. Waits for the Maintainer's port.", z.object({ repo, ref: z.string().min(1).max(200).default("HEAD") }), refuse),
  github_repo_file: read("One file of a maintained repo at a ref. Waits for the Maintainer's port.", z.object({ repo, path: z.string().min(1).max(1000), ref: z.string().min(1).max(200).optional() }), refuse),
};

export const maintainerWrites: Record<string, Write> = {
  github_issue_label: write("Add or remove the Maintainer's labels on a maintained repo's issue. Waits for the Maintainer's port.", z.object({ repo, number: issue, action: z.enum(["add", "remove"]), label: z.string().min(1).max(100).optional() }), refuse, refuse),
  github_issue_state: write(
    "Close or reopen a maintained repo's issue, with a note. Waits for the Maintainer's port.",
    z.object({ repo, number: issue, state: z.enum(["open", "closed"]), reason: z.enum(["completed", "not_planned"]).optional(), note: z.string().min(1).max(60_000).optional() }),
    refuse,
    refuse,
  ),
  github_release_graduate: write("Graduate a maintained repo's stalled pre-release by hand. Waits for the Maintainer's port.", z.object({ repo, tag: z.string().min(1).max(40), publish_notes: z.boolean().optional() }), refuse, refuse),
};
