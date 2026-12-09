import { describe, expect, it } from "bun:test";
import { agentOf, agentOfArgs, primerAgentHeader } from "../src/agent.js";

describe("Primer-Agent", () => {
  it("names the stable key and its label, with Primer's id and label rules", () => {
    expect(agentOf({ key: "researcher", name: "Researcher" })).toEqual({ key: "researcher", name: "Researcher" });
    expect(agentOf({ key: "agent/one", name: "  Agent\n One  " })).toEqual({ key: "agentone", name: "Agent One" });
    expect(agentOf({ key: "a".repeat(80), name: "n".repeat(80) })).toEqual({ key: "a".repeat(64), name: "n".repeat(64) });
    // A 64-unit cut that lands inside a surrogate pair drops the half character rather than the whole label.
    expect(agentOf({ key: "a", name: `${"a".repeat(63)}😀` })).toEqual({ key: "a", name: "a".repeat(63) });
    expect(agentOf({ key: "", name: "Nobody" })).toBeUndefined();
    expect(agentOf(undefined)).toBeUndefined();
  });

  it("drops formatting characters and falls back to the key when the label is empty", () => {
    expect(agentOf({ key: "padd", name: "\u202e\u200b" })).toEqual({ key: "padd", name: "padd" });
    expect(agentOf({ key: "writer", name: "Wri\u0000ter" })).toEqual({ key: "writer", name: "Writer" });
  });

  it("writes one quoted, escaped header value, with the label's UTF-8 bytes on the latin1 wire", () => {
    expect(primerAgentHeader({ key: "researcher", name: "Researcher" })).toBe('researcher; label="Researcher"');
    expect(primerAgentHeader({ key: "x", name: 'Say "hi" \\ bye' })).toBe('x; label="Say \\"hi\\" \\\\ bye"');
    expect(Buffer.from(primerAgentHeader({ key: "x", name: "Zoë" }), "latin1").toString("utf8")).toBe('x; label="Zoë"');
  });

  it("reads the agent a planned write pinned in its args", () => {
    expect(agentOfArgs({ key: "agent-1", name: "Agent One" })).toEqual({ key: "agent-1", name: "Agent One" });
    expect(agentOfArgs({ key: 7 })).toBeUndefined();
    expect(agentOfArgs(null)).toBeUndefined();
  });
});
