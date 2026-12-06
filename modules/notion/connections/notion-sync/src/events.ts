// The events this service posts to the kernel's log (kernel/src/events.ts): only news that involves the owner. Everything else goes to src_notion alone.
import type { Self } from "./map.js";
import type { CommentSignal } from "./map.js";

export const CONNECTION = "notion";

export function commentsEvent(self: Self, page: { id: string; title: string | null; url: string | null }, s: CommentSignal) {
  return {
    connection: CONNECTION,
    resource: self.workspaceId,
    id: `comments:${page.id}:${s.hash}`,
    object: `page:${page.id}`,
    kind: "comments",
    thread: page.id,
    text: `New activity in the comments on "${page.title ?? "an untitled page"}"${s.mentionsMe ? ", mentioning you" : ", in a discussion you are in"}. Read them with notion-get-comments.`,
    labels: s.mentionsMe ? ["mentions_me"] : ["replies_to_me"],
    ...(page.url ? { url: page.url } : {}),
    data: { page_id: page.id, title: (page.title ?? "").slice(0, 200), workspace: self.workspaceName ?? self.workspaceId },
  };
}
