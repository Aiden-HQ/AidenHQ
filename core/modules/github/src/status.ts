import { RepoInput, z } from "@aidenhq/core-sdk";
import { Refused, request, splitRepo } from "./client.ts";
import { write, type Write } from "./tool.ts";

// Commit statuses: what GitHub's branch rules, Ship and people read on a pull request. Today's only writer is code review's
// `aidenhq/review`, one verdict per commit.

export const statusWrites: Record<string, Write> = {
  github_commit_status: write(
    "Set a commit status on a commit: `aidenhq/review` is code review's verdict on a pull request's head (pending while reviewing, success, failure with what is open). The description is at most 140 characters and carries no secrets.",
    z.object({
      repo: RepoInput.describe("owner/repo, or the repository's GitHub address"),
      sha: z.string().regex(/^[0-9a-f]{40}$/).describe("the full commit sha"),
      context: z.string().regex(/^aidenhq\/[a-z][a-z-]{0,40}$/).describe("the status's name, aidenhq/<name>"),
      state: z.enum(["pending", "success", "failure", "error"]),
      description: z.string().max(140),
    }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.description.trim()) throw new Refused("say in the description what the status means");
      return { requests: [request("POST", `/repos/${owner}/${name}/statuses/${a.sha}`, { state: a.state, context: a.context, description: a.description })] };
    },
  ),
};
