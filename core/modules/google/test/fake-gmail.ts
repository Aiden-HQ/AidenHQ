import type { HttpRequest, HttpResponse } from "@aidenhq/core-sdk";

// A scripted Gmail for the label and repair flows: a mailbox of messages with labels, the History records the changes made, and
// the few endpoints the source reads. Synthetic data only.
export type Msg = { id: string; thread: string; labels: string[]; at: number; from?: string; to?: string };

export class FakeGmail {
  email = "owner@example.com";
  head = 200;
  // The oldest history id Gmail still serves: anything older answers 404.
  oldest = 0;
  labels = [
    { id: "INBOX", name: "INBOX", type: "system" },
    { id: "SPAM", name: "SPAM", type: "system" },
    { id: "TRASH", name: "TRASH", type: "system" },
    { id: "Label_A", name: "Aiden", type: "user" },
    { id: "Label_B", name: "Clients", type: "user" },
  ];
  msgs = new Map<string, Msg>();
  records: { id: number; body: Record<string, unknown> }[] = [];
  seen: string[] = [];
  at = Date.parse("2030-06-01T00:00:10Z");

  private bump(body: Record<string, unknown>) {
    this.head += 1;
    this.records.push({ id: this.head, body: { id: String(this.head), ...body } });
  }
  private ref(m: Msg) {
    return { id: m.id, threadId: m.thread, labelIds: m.labels };
  }
  /** Mail already in the mailbox: no history record (it predates the cursor). */
  seed(id: string, thread: string, labels: string[] = ["INBOX"], to?: string) {
    this.msgs.set(id, { id, thread, labels, at: (this.at += 1000), ...(to ? { to } : {}) });
  }
  arrive(id: string, thread: string, labels: string[] = ["INBOX"], from = "alice@corp.test") {
    const m: Msg = { id, thread, labels, at: (this.at += 1000), from };
    this.msgs.set(id, m);
    this.bump({ messagesAdded: [{ message: this.ref(m) }] });
  }
  addLabel(id: string, label: string) {
    const m = this.msgs.get(id)!;
    m.labels = [...new Set([...m.labels, label])];
    this.bump({ labelsAdded: [{ message: this.ref(m), labelIds: [label] }] });
  }
  removeLabel(id: string, label: string) {
    const m = this.msgs.get(id)!;
    m.labels = m.labels.filter((l) => l !== label);
    this.bump({ labelsRemoved: [{ message: this.ref(m), labelIds: [label] }] });
  }
  /** A change Gmail made without a record the source can still read (history expired). */
  quietly(fn: () => void) {
    fn();
  }
  /** A page token Gmail no longer accepts: a list call that sends it is answered 400 as Gmail does. */
  badPage: string | undefined;
  /** The page token every History answer hands back, as a vendor stuck on one token would. */
  historyNext: string | undefined;
  expire() {
    // Every id before the mailbox's current one is gone; the current one (what a fresh profile read names) still serves.
    this.oldest = this.head;
  }

  private json(status: number, body: unknown): HttpResponse {
    return { status, headers: {}, body: JSON.stringify(body) };
  }
  private message(m: Msg) {
    return {
      id: m.id, threadId: m.thread, labelIds: m.labels, internalDate: String(m.at),
      payload: { mimeType: "text/plain", headers: [{ name: "From", value: m.from ?? "alice@corp.test" }, { name: "To", value: m.to ?? this.email }, { name: "Subject", value: `Subject ${m.id}` }], body: { size: 5, data: Buffer.from("hello").toString("base64url") } },
    };
  }
  private eligible(m: Msg) {
    return !m.labels.some((l) => ["DRAFT", "SPAM", "TRASH"].includes(l));
  }

  http = async (req: HttpRequest): Promise<HttpResponse> => {
    const u = new URL(req.url);
    const p = u.pathname.replace("/gmail/v1/users/me", "");
    this.seen.push(`${p}?${u.searchParams.toString()}`);
    if (p === "/profile") return this.json(200, { emailAddress: this.email, historyId: String(this.head) });
    if (p === "/labels") return this.json(200, { labels: this.labels });
    if (p === "/settings/sendAs") return this.json(200, { sendAs: [{ sendAsEmail: this.email, isPrimary: true }, { sendAsEmail: "aria@example.com", verificationStatus: "accepted" }] });
    if (p === "/history") {
      if (this.badPage !== undefined && u.searchParams.get("pageToken") === this.badPage) return this.json(400, { error: { code: 400, message: "Invalid Value", errors: [{ reason: "invalid" }] } });
      const start = Number(u.searchParams.get("startHistoryId"));
      if (start < this.oldest) return this.json(404, { error: { code: 404, message: "Requested entity was not found." } });
      const recs = this.records.filter((r) => r.id > start).map((r) => r.body);
      return this.json(200, { history: recs.length ? recs : undefined, historyId: String(this.head), ...(this.historyNext ? { nextPageToken: this.historyNext } : {}) });
    }
    const one = /^\/messages\/(.+)$/.exec(p);
    if (one) {
      const m = this.msgs.get(decodeURIComponent(one[1]!));
      return m ? this.json(200, this.message(m)) : this.json(404, { error: { code: 404, message: "Not Found" } });
    }
    if ((p === "/messages" || p === "/threads") && this.badPage !== undefined && u.searchParams.get("pageToken") === this.badPage) return this.json(400, { error: { code: 400, message: "Invalid Value", errors: [{ reason: "invalid" }] } });
    if (p === "/messages") {
      const after = Number(/after:(\d+)/.exec(u.searchParams.get("q") ?? "")?.[1] ?? 0) * 1000;
      const all = [...this.msgs.values()].filter((m) => m.at >= after).sort((a, b) => b.at - a.at);
      const size = Number(u.searchParams.get("maxResults") ?? 100);
      const from = Number(u.searchParams.get("pageToken") ?? 0);
      const page = all.slice(from, from + size);
      return this.json(200, { messages: page.map((m) => ({ id: m.id, threadId: m.thread })), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) });
    }
    if (p === "/threads") {
      const label = u.searchParams.get("labelIds");
      const ids = [...new Set([...this.msgs.values()].filter((m) => this.eligible(m) && label !== null && m.labels.includes(label)).map((m) => m.thread))].sort();
      const size = Number(u.searchParams.get("maxResults") ?? 100);
      const from = Number(u.searchParams.get("pageToken") ?? 0);
      return this.json(200, { threads: ids.slice(from, from + size).map((id) => ({ id })), ...(from + size < ids.length ? { nextPageToken: String(from + size) } : {}) });
    }
    const th = /^\/threads\/(.+)$/.exec(p);
    if (th) {
      const id = decodeURIComponent(th[1]!);
      const ms = [...this.msgs.values()].filter((m) => m.thread === id);
      return ms.length ? this.json(200, { id, messages: ms.map((m) => ({ id: m.id, threadId: id, labelIds: m.labels })) }) : this.json(404, { error: { code: 404, message: "Not Found" } });
    }
    return this.json(404, { error: { code: 404, message: `unscripted ${p}` } });
  };
}
