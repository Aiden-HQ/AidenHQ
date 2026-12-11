import { generateKeyPairSync } from "node:crypto";
import { argsDigest, signSendAuth, type SendAnswer, type SendAuth } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";

// What every chat adapter owes the kernel's write gate, run once by each adapter's own test over MCP: nothing reaches the vendor
// without the kernel's authorization for exactly these arguments, text goes out only with the agent's signature (the owner's own
// action excepted), a forward never goes out, and a replay sends once. Vendor-specific cases (pairing, auth, shapes) stay per adapter.
export type ContractWorld = {
  call(tool: string, args: Record<string, unknown>, token?: string): Promise<SendAnswer>;
  // An authorization as the kernel mints it; each call gets its own effect key unless one is given.
  sign(tool: string, args: unknown, o?: Partial<SendAuth>): string;
  // Every call that reached the vendor, of any write tool.
  vendorCalls(): number;
  tools(): Promise<string[]>;
};

export type AdapterSpec = {
  name: string;
  workspace: string;
  connection: string;
  signature: string;
  make(): Promise<ContractWorld>;
  send: string;
  // Another write tool taking the same arguments, to show an authorization is bound to its tool.
  reply: string;
  forward: string;
  // The send tool's arguments for a text.
  text(text: string): Record<string, unknown>;
  // The same signed text for another destination.
  elsewhere: Record<string, unknown>;
  forwardArgs: Record<string, unknown>;
  // Tools that are reads, health or sign-in: every other tool the server registers is a write.
  nonWrites: string[];
  // Every write tool, with arguments that pass its schema.
  writes: Record<string, Record<string, unknown>>;
  // Signed text tools, which deliver with the signature and are refused without; and tools needing only the authorization.
  signedTools: [string, Record<string, unknown>][];
  bareTools: [string, Record<string, unknown>][];
  // Whether the connection's health read fails while the account is in this state.
  ownerFails(state: string): Promise<boolean>;
};

export function adapterContract(s: AdapterSpec) {
  const SIG = s.signature;
  const signed = s.text(`hello\n\n${SIG}`);
  let key = 0;
  const auth = (w: ContractWorld, tool: string, args: unknown, o: Partial<SendAuth> = {}) => w.sign(tool, args, { effectKey: `k${++key}`, ...o });
  const t = (title: string, fn: () => Promise<void>) => test(`${s.name}: ${title}`, fn, 60_000);

  t("an authorized, signed send is delivered once", async () => {
    const w = await s.make();
    expect((await w.call(s.send, signed, auth(w, s.send, signed))).outcome).toBe("delivered");
    expect(w.vendorCalls()).toBe(1);
  });

  t("a send with no authorization, a malformed one or one signed by another key is refused, and nothing reaches the vendor", async () => {
    const w = await s.make();
    expect(await w.call(s.send, signed)).toEqual({ outcome: "refused", why: "unsigned" });
    expect(await w.call(s.send, signed, "not-a-token")).toEqual({ outcome: "refused", why: "bad_signature" });
    const forged = signSendAuth(generateKeyPairSync("ed25519").privateKey, { workspace: s.workspace, writeId: "w1", effectKey: "kf", connection: s.connection, tool: s.send, digest: argsDigest(signed), exp: Date.now() + 60_000, signature: SIG });
    expect(await w.call(s.send, signed, forged)).toEqual({ outcome: "refused", why: "bad_signature" });
    expect(w.vendorCalls()).toBe(0);
  });

  t("an altered, expired, other-tool, other-connection or other-workspace authorization is refused", async () => {
    const w = await s.make();
    const token = auth(w, s.send, signed);
    const altered = { outcome: "refused", why: "altered" } as const;
    expect(await w.call(s.send, s.text(`hellp\n\n${SIG}`), token)).toEqual(altered);
    expect(await w.call(s.send, s.elsewhere, token)).toEqual(altered);
    expect(await w.call(s.send, signed, auth(w, s.reply, signed))).toEqual(altered);
    expect(await w.call(s.send, signed, auth(w, s.send, signed, { connection: "other" }))).toEqual(altered);
    expect(await w.call(s.send, signed, auth(w, s.send, signed, { workspace: "another-workspace" }))).toEqual(altered);
    expect(await w.call(s.send, signed, auth(w, s.send, signed, { exp: Date.now() - 1 }))).toEqual({ outcome: "refused", why: "expired" });
    expect(w.vendorCalls()).toBe(0);
  });

  t("text without the agent signature is refused even with a valid authorization; the owner's own action carries their words unsigned", async () => {
    const w = await s.make();
    const noSig = { outcome: "refused", why: "no_agent_signature" } as const;
    const bare = s.text("hello");
    expect(await w.call(s.send, bare, auth(w, s.send, bare))).toEqual(noSig);
    // Quoted, or not its own paragraph, the signature is not the text's own; an authorization naming none never passes a signed tool.
    for (const text of [`hello\n\n> ${SIG}`, `hello ${SIG}`]) expect(await w.call(s.send, s.text(text), auth(w, s.send, s.text(text)))).toEqual(noSig);
    expect(await w.call(s.send, signed, auth(w, s.send, signed, { signature: "" }))).toEqual(noSig);
    expect(w.vendorCalls()).toBe(0);
    expect((await w.call(s.send, bare, auth(w, s.send, bare, { owner: true }))).outcome).toBe("delivered");
    expect(w.vendorCalls()).toBe(1);
  });

  t("an agent forward never dispatches, authorized or not", async () => {
    const w = await s.make();
    expect(await w.call(s.forward, s.forwardArgs, auth(w, s.forward, s.forwardArgs))).toMatchObject({ outcome: "refused", why: "refused" });
    expect(await w.call(s.forward, s.forwardArgs)).toMatchObject({ outcome: "refused", why: "refused" });
    expect(w.vendorCalls()).toBe(0);
  });

  t("a replayed or concurrent authorization sends once and answers the recorded result", async () => {
    const w = await s.make();
    const token = auth(w, s.send, signed);
    const first = await w.call(s.send, signed, token);
    expect(first.outcome).toBe("delivered");
    expect(await w.call(s.send, signed, token)).toEqual(first);
    expect(w.vendorCalls()).toBe(1);
    const c = await s.make();
    const again = auth(c, s.send, signed);
    const both = await Promise.all([c.call(s.send, signed, again), c.call(s.send, signed, again)]);
    expect(both.map((r) => r.outcome)).toContain("delivered");
    expect(c.vendorCalls()).toBe(1);
  });

  t("every write tool the server registers is in the guarded table, and none runs without authorization", async () => {
    const w = await s.make();
    const writes = (await w.tools()).filter((n) => !s.nonWrites.includes(n) && !n.startsWith("aidenhq_pair_") && n !== "aidenhq_unpair");
    expect(writes.sort()).toEqual(Object.keys(s.writes).sort());
    for (const name of writes) expect(await w.call(name, s.writes[name]!), name).toMatchObject({ outcome: "refused" });
    expect(w.vendorCalls()).toBe(0);
  });

  t("each signed text tool needs the signature, the others only the authorization", async () => {
    const w = await s.make();
    for (const [name, args] of [...s.signedTools, ...s.bareTools]) expect((await w.call(name, args, auth(w, name, args))).outcome, name).toBe("delivered");
    for (const [name, args] of s.signedTools) {
      const unsigned = { ...args, text: "x" };
      expect((await w.call(name, unsigned, auth(w, name, unsigned))).outcome, name).toBe("refused");
    }
  });

  t("the connection's health read fails while the account is not signed in or was revoked", async () => {
    expect(await s.ownerFails("ok")).toBe(false);
    expect(await s.ownerFails("missing")).toBe(true);
    expect(await s.ownerFails("expired")).toBe(true);
  });
}
