// task_files and task_file_upload give each file an absolute link the owner can open: the board's public address (the kernel's
// directory `board_origin`) plus the board's own download path. Without a public address (a loopback-only board) no `url`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bridge, parse } from "./helpers.ts";

const ORIGIN = "https://board.example.ts.net";
const TASK = { id: "11111111-1111-1111-1111-111111111111", identifier: "WOR-1", title: "Report", status: "in_progress", assigneeAgentId: "me" };
const REPORT = { id: "aaaaaaaa-aaaa-aaaa-aaaa-000000000001", issueId: TASK.id, originalFilename: "report.pdf", contentType: "application/pdf", byteSize: 2048, createdAt: "2026-11-19T00:00:00Z", createdByUserId: "owner" };
const TEXT = { id: "aaaaaaaa-aaaa-aaaa-aaaa-000000000002", issueId: TASK.id, originalFilename: "report.pdf.txt", contentType: "text/plain", byteSize: 120, createdAt: "2026-11-19T00:00:01Z", createdByUserId: "owner" };

/** A fake control plane holding one PDF and its text version; an upload appends the file it is sent. */
function world() {
  const files = [REPORT, TEXT];
  const handler = (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const url = req.url ?? "";
      const send = (x, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(x)));
      if (url === "/api/agents/me") return send({ id: "me", name: "Engineer", companyId: "co" });
      if (url.startsWith("/api/companies/")) return send([]);
      const ref = (r: string) => r === TASK.id || r === TASK.identifier;
      if (/^\/api\/issues\/[^/]+\/attachments$/.test(url)) return send(files);
      const m = /^\/api\/issues\/([^/]+)$/.exec(url);
      if (m && ref(m[1]!)) return send(TASK);
      res.statusCode = 404;
      res.end("{}");
    });
  };
  // The board's internal upload route answers the new file in the browser's shape (fileViews: no url).
  const board = (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const sent = JSON.parse(body || "{}");
      const created = { id: "aaaaaaaa-aaaa-aaaa-aaaa-000000000003", issueId: TASK.id, originalFilename: sent.name, contentType: sent.type || "text/markdown", byteSize: 9, createdAt: "2026-11-19T00:00:02Z", createdByUserId: null };
      files.push(created);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ file: { id: created.id, name: created.originalFilename, type: created.contentType, size: created.byteSize, createdAt: created.createdAt, by: "agent", textOf: null } }));
    });
  };
  return { handler, board };
}

test("task_files gives every file the board's absolute url, the PDF's text version still named", async () => {
  const { handler, board } = world();
  const { call } = bridge({ handler, board, agents: { me: { key: "engineer" } }, task: TASK.id, boardOrigin: ORIGIN });
  const { out, error } = parse(await call("task_files", { issue: "WOR-1" }));
  assert.equal(error, undefined);
  assert.deepEqual(out.files.map((f: any) => ({ id: f.id, url: f.url, text_version: f.text_version })), [
    { id: REPORT.id, url: `${ORIGIN}/api/issues/WOR-1/files/${REPORT.id}`, text_version: TEXT.id },
    { id: TEXT.id, url: `${ORIGIN}/api/issues/WOR-1/files/${TEXT.id}`, text_version: undefined },
  ]);
  // The existing fields are unchanged.
  assert.deepEqual({ ...out.files[0], url: undefined }, { id: REPORT.id, name: "report.pdf", type: "application/pdf", size: 2048, createdAt: "2026-11-19T00:00:00Z", from: "user", text_version: TEXT.id, url: undefined });
});

test("task_file_upload returns the same absolute url for the file it stored", async () => {
  const { handler, board } = world();
  const { call } = bridge({ handler, board, agents: { me: { key: "engineer" } }, task: TASK.id, boardOrigin: ORIGIN });
  const { out, error } = parse(await call("task_file_upload", { issue: "WOR-1", name: "summary.md", text: "# Summary\n" }));
  assert.equal(error, undefined);
  assert.equal(out.file.name, "summary.md");
  assert.equal(out.file.url, `${ORIGIN}/api/issues/WOR-1/files/${out.file.id}`);
});

test("without a public board address the tools leave url out, never a container-local one", async () => {
  const { handler, board } = world();
  const { call } = bridge({ handler, board, agents: { me: { key: "engineer" } }, task: TASK.id });
  const listed = parse(await call("task_files", { issue: "WOR-1" }));
  assert.ok(listed.out.files.length && listed.out.files.every((f: any) => !("url" in f)));
  const uploaded = parse(await call("task_file_upload", { issue: "WOR-1", name: "summary.md", text: "# Summary\n" }));
  assert.equal(uploaded.error, undefined);
  assert.equal("url" in uploaded.out.file, false);
});
