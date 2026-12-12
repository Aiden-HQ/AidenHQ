import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { machine } from "../updater/wire-world.ts";

// The board's proxy config as the wired updater writes it (a host re-render beside a fake Docker), on the release's own pinned Caddy, for every exposure mode of a minimal
// install (no optional modules, no module door, no trusted web service): Caddy accepts each file, and in every mode the loopback
// site the updater probes (127.0.0.1:3121) reaches the kernel and 3130 the apps gate, so the pre-open held check sees the candidate
// through the real proxy. The external hops (certificates, tailnet) are each install's own and are checked after open.
// CI: job core-image (real Docker).
const pins = z.object({ images: z.record(z.string(), z.string()) }).parse(await Bun.file(new URL("../../release-pins.json", import.meta.url)).json());
const CADDY = pins.images.caddy ?? "";
const RELEASE = "core-2026.12.20";
type Exposure = Parameters<ReturnType<typeof machine>["w"]["host"]["rerender"]>[0];
const MODES: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  lan: { mode: "local", lan: true, ip: "192.168.1.20" },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
};
const dir = mkdtempSync(join(tmpdir(), "ahq-exposure-"));
const id = crypto.randomUUID().slice(0, 8);
const network = `ahqexp${id}`;
const started: string[] = [];
const run = async (argv: string[]) => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", timeout: 300_000 });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};
const ok = async (argv: string[]) => {
  const r = await run(argv);
  if (r.code !== 0) throw new Error(`${argv.join(" ")} failed (${r.code}): ${(r.err || r.out).slice(0, 800)}`);
  return r.out;
};
// The Caddyfile the wired updater writes for an exposure.
const caddyfile = async (e: Exposure) => {
  const m = machine();
  try {
    await m.w.host.rerender(e);
    return readFileSync(join(m.paths.opt, "Caddyfile"), "utf8");
  } finally {
    rmSync(m.dir, { recursive: true, force: true });
  }
};
afterAll(async () => {
  for (const c of started) await run(["docker", "rm", "-f", c]);
  await run(["docker", "network", "rm", network]);
});

for (const [name, e] of Object.entries(MODES)) {
  test(`${name}: the generated Caddyfile is valid on the release's Caddy`, async () => {
    const file = join(dir, `${name}.Caddyfile`);
    writeFileSync(file, await caddyfile(e));
    await ok(["docker", "run", "--rm", "-v", `${file}:/etc/caddy/Caddyfile:ro`, CADDY, "caddy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
  }, 300_000);
}

test("the loopback board site reaches the held candidate and the apps gate through the generated config", async () => {
  await ok(["docker", "network", "create", network]);
  // Stand-ins for the held kernel and the gate, answering as they do (lifecycle/open.ts, the gate's /.aidenhq/live).
  const stub = (alias: string, port: number, body: string) => {
    const file = join(dir, `${alias}.Caddyfile`);
    writeFileSync(file, `{\n\tadmin off\n\tauto_https off\n}\n:${port} {\n${body}\n}\n`);
    return file;
  };
  const kernel = stub("kernel", 3000, `\trespond /ready "aidenhq-held prepared ${RELEASE}" 503`);
  const gate = stub("gate", 3130, `\trespond /.aidenhq/live "aidenhq-gate" 200`);
  for (const [alias, file] of [["kernel", kernel], ["gate", gate]] as const) {
    const c = `ahqexp-${alias}-${id}`;
    await ok(["docker", "run", "-d", "--name", c, "--network", network, "--network-alias", alias, "-v", `${file}:/etc/caddy/Caddyfile:ro`, CADDY]);
    started.push(c);
  }
  const board = join(dir, "board.Caddyfile");
  writeFileSync(board, await caddyfile(MODES.local ?? { mode: "local", lan: false }));
  const c = `ahqexp-caddy-${id}`;
  await ok(["docker", "run", "-d", "--name", c, "--network", network, "-p", "127.0.0.1::3121", "-p", "127.0.0.1::3130", "-v", `${board}:/etc/caddy/Caddyfile:ro`, CADDY]);
  started.push(c);
  const port = async (p: number) => Number((await ok(["docker", "port", c, `${p}/tcp`])).trim().split(":").pop());
  const [board3121, apps3130] = [await port(3121), await port(3130)];
  const get = async (url: string) => {
    for (let i = 0; i < 60; i++) {
      const r = await fetch(url, { signal: AbortSignal.timeout(3_000) }).then(async (x) => ({ status: x.status, body: (await x.text()).trim() }), () => null);
      if (r && r.status !== 502) return r;
      await Bun.sleep(500);
    }
    throw new Error(`${url} never answered`);
  };
  expect(await get(`http://127.0.0.1:${board3121}/ready`)).toEqual({ status: 503, body: `aidenhq-held prepared ${RELEASE}` });
  expect(await get(`http://127.0.0.1:${apps3130}/.aidenhq/live`)).toEqual({ status: 200, body: "aidenhq-gate" });
}, 300_000);
