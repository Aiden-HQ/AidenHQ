// What this service posts to the kernel's log (kernel/src/events.ts): only news that involves the owner (an issue assigned to them, a comment on
// their issue). Everything else goes to src_linear alone. `thread` is the issue's identifier, so an assignment and the comments on it share one Intake conversation.
import type { Comment, Issue, Person } from "./map.js";

export const CONNECTION = "linear";
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function assignedEvent(i: Issue) {
  return {
    connection: CONNECTION, resource: i.team ?? "linear", id: `assigned:${i.issue_id}:${i.source_updated_at}`, object: `issue:${i.issue_id}`, kind: "issue_assigned", thread: i.identifier,
    text: clip(`${i.identifier} was assigned to you: ${i.title ?? ""}`, 400), labels: ["assigned_to_me"], ...(i.url ? { url: i.url } : {}),
    data: { identifier: i.identifier, status: i.status ?? null, priority: i.priority ?? null },
  };
}

/** `mentions`: the body names the owner (`@handle`, `@name` or their email); otherwise the comment is on an issue they own or created. */
export function commentEvent(i: Issue, c: Comment, me: Person) {
  const body = c.body.toLowerCase();
  const mentions = [me.handle, me.name, me.email].some((n) => n && body.includes(`@${n.toLowerCase()}`)) || (me.email !== null && body.includes(me.email.toLowerCase()));
  return {
    connection: CONNECTION, resource: i.team ?? "linear", id: `comment:${c.comment_id}`, object: `comment:${c.comment_id}`, kind: "comment", thread: i.identifier,
    ...(c.author_id ? { author: c.author_id } : {}), ...(c.author ? { author_name: c.author } : {}), text: clip(c.body, 1500), labels: mentions ? ["mentions_me"] : ["replies_to_me"], ...(c.url ?? i.url ? { url: (c.url ?? i.url) as string } : {}),
    data: { identifier: i.identifier, issue_title: clip(i.title ?? "", 150) },
  };
}
