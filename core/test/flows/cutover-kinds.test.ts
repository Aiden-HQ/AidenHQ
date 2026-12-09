import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { approvalCarries, historyState, KIND_TOOLS, mappedKind, NOT_CARRIED, TOOL_RENAMES, toolArgs, WRITE_MAPS } from "../../src/cutover/index.ts";
import { legacyKinds } from "../fixtures/legacy-official/kinds.ts";

// The legacy write-record import names every legacy write kind: a core tool, or why it is left behind. A kind or tool a legacy
// module gains must be named in cutover/map.ts, or this fails.

const CORE = join(import.meta.dirname, "../../modules");
/** Every tool the core's manifests declare, plus the core's own fleet operation. */
function coreTools(): Set<string> {
  const out = new Set<string>(["core.fleet_operate"]);
  for (const m of readdirSync(CORE)) {
    const file = join(CORE, m, "manifest.yaml");
    if (!existsSync(file)) continue;
    const y = Bun.YAML.parse(readFileSync(file, "utf8")) as { connections?: Record<string, { tools?: Record<string, unknown> }> };
    for (const [c, v] of Object.entries(y.connections ?? {})) for (const cls of ["read", "write", "destructive"]) for (const t of (v.tools?.[cls] as string[] | undefined) ?? []) out.add(`${c}.${t}`);
  }
  return out;
}
const SHAPES: unknown[] = [undefined, {}, { documentId: "d1", body: "b", content: "c" }, { document_id: "d", thread_id: "t" }];
const targets = (kind: string): string[] =>
  SHAPES.flatMap((a) => {
    const m = mappedKind(kind, a, WRITE_MAPS);
    return "kind" in m ? [] : [`${m.connection}.${m.tool}`];
  });
const reason = (kind: string) => {
  const m = mappedKind(kind, {}, WRITE_MAPS);
  return "kind" in m ? m : undefined;
};
const wild = (id: string) => `${id.slice(0, id.indexOf("."))}.*`;

describe("legacy write kinds in the core", async () => {
  const legacy = await legacyKinds();
  const core = coreTools();

  test("the legacy tree names kinds and tools (the enumeration reads something)", () => {
    expect(legacy.kinds.length).toBeGreaterThan(40);
    expect(legacy.kinds.map((k) => k.kind)).toEqual(expect.arrayContaining(["slack.post", "telegram.send", "primer.publish", "github.merge", "kernel.fleet_op", "codehost-local.merge"]));
    expect(legacy.tools.length).toBeGreaterThan(30);
  });

  test("every legacy kind maps to a tool the core declares, or is left behind with a reason", () => {
    for (const { kind, tools } of legacy.kinds) {
      const to = targets(kind);
      if (to.length) {
        expect(to.filter((t) => !core.has(t)), `${kind} maps to a tool no core manifest declares`).toEqual([]);
        // A kind that routed tools in legacy stands for those tools (renamed where the core moved them), never another.
        if (tools.length) {
          const want = tools.map((t) => TOOL_RENAMES[t] ?? t);
          expect(to.filter((t) => !want.includes(t)), `${kind} maps outside the tools legacy routed into it`).toEqual([]);
        }
      } else {
        expect(reason(kind)?.why, `${kind} is neither mapped nor listed as not carried`).toBeTruthy();
      }
    }
  });

  test("every legacy connection write maps to a tool the core declares, or is left behind with a reason", () => {
    for (const id of legacy.tools) {
      const to = targets(id);
      if (to.length) expect(core.has(to[0]!), `${id} maps to ${to[0]}, which no core manifest declares`).toBe(true);
      else expect(reason(id)?.why, `${id} is neither mapped nor listed as not carried`).toBeTruthy();
    }
  });

  test("no row of the maps is stale", () => {
    const kinds = new Set(legacy.kinds.map((k) => k.kind));
    const tools = new Set([...legacy.every, ...legacy.kinds.flatMap((k) => k.tools)]);
    const conns = new Set([...tools, ...kinds].map(wild));
    for (const k of Object.keys(KIND_TOOLS)) expect(kinds.has(k), `KIND_TOOLS names ${k}, which no legacy module declares`).toBe(true);
    for (const k of Object.keys(TOOL_RENAMES)) expect(tools.has(k) || kinds.has(k), `TOOL_RENAMES names ${k}, which legacy has no tool of`).toBe(true);
    for (const [k, to] of Object.entries(TOOL_RENAMES)) expect(core.has(to), `${k} is renamed to ${to}, which no core manifest declares`).toBe(true);
    for (const k of Object.keys(NOT_CARRIED)) expect(k.endsWith(".*") ? conns.has(k) : kinds.has(k) || tools.has(k), `NOT_CARRIED names ${k}, which legacy does not have`).toBe(true);
    for (const k of Object.keys(KIND_TOOLS)) expect(NOT_CARRIED[k], `${k} is both mapped and not carried`).toBeUndefined();
  });

  test("a kind that stands for several tools picks by its own arguments", () => {
    expect(mappedKind("primer.publish", { content: "x", format: "markdown", title: "t" }, WRITE_MAPS)).toMatchObject({ connection: "primer", tool: "primer_create_document" });
    expect(mappedKind("primer.publish", { content: "x", format: "markdown", documentId: "doc-12345678" }, WRITE_MAPS)).toMatchObject({ connection: "primer", tool: "primer_add_version" });
    expect(mappedKind("primer.reply", { document_id: "d", thread_id: "t", body: "hi" }, WRITE_MAPS)).toMatchObject({ connection: "primer", tool: "primer_reply_to_thread" });
    expect(mappedKind("primer.reply", { document_id: "d", thread_id: "t" }, WRITE_MAPS)).toMatchObject({ connection: "primer", tool: "primer_resolve_thread" });
  });

  test("a stateful deploy is asked for again, and the planner's own fields are not the tool's arguments", () => {
    expect(mappedKind("apps-platform.deploy", { name: "a", sha: "x", stateful: true }, WRITE_MAPS)).toMatchObject({ kind: "refused", code: "not_carried" });
    expect(mappedKind("apps-platform.deploy", { name: "a", sha: "x", stateful: false }, WRITE_MAPS)).toMatchObject({ connection: "apps", tool: "app_deploy" });
    const post = mappedKind("slack.post", {}, WRITE_MAPS);
    if ("kind" in post) throw new Error("slack.post is mapped");
    expect(toolArgs({ channel: "C0123456", text: "hi", agent: "ada", by_record: true }, post.omit)).toEqual({ channel: "C0123456", text: "hi" });
  });

  test("a pending fleet operation or Slack note is asked for again; the same kinds finished or uncertain keep their tool", () => {
    for (const k of ["kernel.fleet_op", "slack.memory"]) expect(mappedKind(k, {}, WRITE_MAPS)).toMatchObject({ pending: expect.stringContaining("again") });
    expect(mappedKind("slack.post", {}, WRITE_MAPS)).not.toHaveProperty("pending");
  });

  test("a kind a core tool cannot take is left behind rather than opened as a request that cannot run", () => {
    expect(reason("apps-platform.run")?.why).toContain("generation");
  });

  test("a kind the maps do not name falls back to its own connection and tool", () => {
    expect(mappedKind("chat.send", {}, WRITE_MAPS)).toMatchObject({ connection: "chat", tool: "send" });
    expect(mappedKind("nodot", {}, WRITE_MAPS)).toMatchObject({ kind: "refused", code: "unmapped_kind" });
  });

  test("an approval carries only onto the tool its kind stands for, and never onto a kind left behind", () => {
    const now = new Date();
    const legacyReq = { tool: "slack.post", args: { channel: "C1", text: "hi", agent: "ada" }, expiresAt: new Date(now.getTime() + 1e6) };
    expect(approvalCarries(legacyReq, { tool: "slack_bot.slack_post", args: { channel: "C1", text: "hi" } }, now, WRITE_MAPS)).toBe(true);
    expect(approvalCarries(legacyReq, { tool: "slack.slack_post", args: { channel: "C1", text: "hi" } }, now, WRITE_MAPS)).toEqual({ why: "tool" });
    expect(approvalCarries(legacyReq, { tool: "slack_bot.slack_post", args: { channel: "C1", text: "hi!" } }, now, WRITE_MAPS)).toEqual({ why: "args" });
    expect(approvalCarries({ ...legacyReq, tool: "github.merge" }, { tool: "github.pr_merge", args: legacyReq.args }, now, WRITE_MAPS)).toEqual({ why: "unprovable" });
  });
});

describe("a finished legacy record's state", () => {
  test("a send legacy settled as failed with an unknown outcome stays unknown", () => {
    expect(historyState("failed", "outcome unknown: telegram_account didn't answer in time (it may have run; it is not sent again)")).toBe("unknown");
    expect(historyState("failed", "outcome unknown: hubspot sent no answer to the call")).toBe("unknown");
    // The Telegram, WhatsApp and Primer executors' own markers.
    expect(historyState("failed", "Outcome unknown: Telegram didn't confirm the message in time. Check the chat in Telegram before asking again.")).toBe("unknown");
    expect(historyState("failed", "outcome unknown (fetch failed): check the document's versions on Primer before publishing again")).toBe("unknown");
  });
  test("only the text's start says so, and other endings keep their meaning", () => {
    expect(historyState("failed", "the vendor said: outcome unknown: later")).toBe("failed");
    expect(historyState("failed", "rate limited")).toBe("failed");
    expect(historyState("failed", "outcome unknowns are not a marker")).toBe("failed");
    expect(historyState("failed", undefined)).toBe("failed");
    expect(historyState("done", "outcome unknown: x")).toBe("delivered");
    for (const s of ["rejected", "stale", "cancelled"]) expect(historyState(s, undefined)).toBe("cancelled");
  });
});
