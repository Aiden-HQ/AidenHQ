// `bun run dev:board [--state fresh|empty|full] [--slow <ms>]`: the Board web on fixtures, for working on the UI.
// The API is web/dev/mock-api.ts, a neutral fixture server, so the UI runs without a kernel. Starts the mock on :3128 (not the kernel's admin port) and
// Vite on :5173 (the printed URL), and stops both on exit.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
const state = flag("state") ?? "full";
const slow = flag("slow");
const mockPort = process.env.MOCK_PORT ?? "3128";
if (!["fresh", "empty", "full"].includes(state)) { console.error("--state is fresh, empty or full"); process.exit(2); }
if (slow !== undefined && !/^\d+$/.test(slow)) { console.error("--slow is a number of milliseconds"); process.exit(2); }

if (!existsSync(`${web}node_modules`) && spawnSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: web, stdio: "inherit" }).status !== 0) process.exit(1);

const children: ChildProcess[] = [];
const stop = () => { for (const c of children) c.kill("SIGTERM"); };
process.on("SIGINT", () => { stop(); process.exit(0); });
process.on("SIGTERM", () => { stop(); process.exit(0); });
process.on("exit", stop);

const mock = spawn("node", ["dev/mock-api.ts"], { cwd: web, stdio: "inherit", env: { ...process.env, PORT: mockPort } });
const vite = spawn("bun", ["run", "dev"], { cwd: web, stdio: "inherit", env: { ...process.env, MOCK_PORT: mockPort } });
children.push(mock, vite);
for (const c of children) c.on("exit", (code) => { stop(); process.exit(code ?? 1); });

// The mock keeps its state in memory: a query on /__mock sets it (see the header of web/dev/mock-api.ts).
const query = [state === "fresh" ? "welcome=1&gs=fresh" : state === "empty" ? "empty=1" : "", slow ? `slow=${slow}` : ""].filter(Boolean).join("&");
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`http://127.0.0.1:${mockPort}/__mock?${query}`)).ok) break; } catch { /* the mock is still starting */ }
  await new Promise((r) => setTimeout(r, 200));
}
console.log(`board dev (${state}${slow ? `, ${slow} ms` : ""}): http://localhost:5173`);
