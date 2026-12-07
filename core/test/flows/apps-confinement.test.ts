import { expect, test } from "bun:test";
import { Refused, runArgs, type Ctx } from "../../launcher/kinds.ts";
import { AppSpec } from "../../launcher/protocol.ts";
import { AppDecl as Decl, confinement } from "../../src/runtime/index.ts";

// An app's declared `caps` and `isolation` reach its `docker run` line (legacy apps-mcp policy.ts: cap_add, runtime runsc).
const ctx = (runtime: string): Ctx => ({ state: "/state", runtime, network: "aidenhq-boxes", boxUrl: "http://box", user: "1000:1000", now: 0 });
const spec = (extra: Partial<AppSpec> = {}) => ({ kind: "app" as const, ...AppSpec.parse({ image: `sha256:${"a".repeat(64)}`, port: 8080, health: "/health", limits: { memoryMb: 512, cpus: 1, pids: 256 }, stateful: false, env: {}, secrets: {}, ...extra }) });

test("an app adds back only the capabilities it declares, after dropping all", () => {
  const plain = runArgs("app-dash", 1, spec(), ctx("runc"));
  expect(plain).toContain("--cap-drop");
  expect(plain).not.toContain("--cap-add");
  const args = runArgs("app-dash", 1, spec({ caps: ["NET_ADMIN", "NET_RAW"] }), ctx("runsc"));
  const at = args.indexOf("ALL");
  expect(args.slice(at + 1, at + 5)).toEqual(["--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW"]);
  expect(() => AppSpec.parse({ ...spec(), kind: undefined, caps: ["ALL --privileged"] })).toThrow();
});

test("an untrusted app runs under gVisor or not at all", () => {
  expect(runArgs("app-dash", 1, spec({ untrusted: true }), ctx("runsc"))).toContain("--runtime=runsc");
  expect(() => runArgs("app-dash", 1, spec({ untrusted: true }), ctx("runc"))).toThrow(Refused);
});

test("a third-party module's app is always untrusted and adds no capability; an official or local one gets what it declares", () => {
  expect(confinement(Decl.parse({}), "third-party")).toEqual({ untrusted: true });
  expect(() => confinement(Decl.parse({ caps: ["NET_ADMIN"] }), "third-party")).toThrow(/adds no capability/);
  expect(confinement(Decl.parse({ caps: ["NET_ADMIN"], isolation: "untrusted" }), "local")).toEqual({ caps: ["NET_ADMIN"], untrusted: true });
  expect(confinement(Decl.parse({ isolation: "trusted" }), "official")).toEqual({});
});
