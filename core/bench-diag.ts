import { spawnSync } from "node:child_process";
import pg from "pg";
const t = () => performance.now();
const out: Record<string, number> = {};
let a = t(); let x = 0; for (let i = 0; i < 3e7; i++) x = (x * 31 + i) % 1000003; out.cpu_loop_ms = t() - a;
a = t(); for (let i = 0; i < 2000; i++) JSON.parse(JSON.stringify({ a: [1, 2, 3], b: "x".repeat(200), i })); out.json_ms = t() - a;
for (const [name, url] of Object.entries({ db: process.env.DATABASE_URL, db_direct: process.env.DB_DIRECT })) {
  if (!url) continue;
  a = t(); const c = new pg.Client({ connectionString: url }); await c.connect(); out[`${name}_connect_ms`] = t() - a;
  a = t(); for (let i = 0; i < 2000; i++) await c.query("select 1"); out[`${name}_2000_selects_ms`] = t() - a;
  a = t(); await c.query("create database bench_x template template0"); out[`${name}_createdb_ms`] = t() - a;
  await c.query("drop database bench_x"); await c.end();
  a = t(); for (let i = 0; i < 20; i++) { const d = new pg.Client({ connectionString: url }); await d.connect(); await d.end(); } out[`${name}_20_connects_ms`] = t() - a;
}
const sp = (argv: string[], n = 20) => { const s = t(); for (let i = 0; i < n; i++) spawnSync(argv[0]!, argv.slice(1)); return (t() - s) / n; };
out.spawn_true_ms = sp(["/usr/bin/true"]);
out.spawn_bun_e_ms = sp([process.execPath, "-e", "0"], 10);
if (process.platform === "linux") {
  out.spawn_bwrap_true_ms = sp(["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev", "/usr/bin/true"]);
}
console.log(JSON.stringify(out, (_, v) => typeof v === "number" ? Math.round(v * 10) / 10 : v));
