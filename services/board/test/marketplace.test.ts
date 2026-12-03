// Sources: the built-in ones never list or read as newer; an added one is newer only when its own folder changed since the pin.
import { describe, expect, it } from "bun:test";
import { marketplacesOf, type Resolve } from "../src/marketplace.js";

const a = "a".repeat(40);
const b = "b".repeat(40);
const c = "c".repeat(40);
const yes = async () => true;
const kernel = { name: "kernel", marketplaces: [
  { name: "aidenhq", url: "https://github.com/Aiden-HQ/AidenHQ.git", sha: a },
  { name: "library", url: "https://github.com/Aiden-HQ/aidenhq-distro.git", path: "library", sha: a, builtin: true },
  { name: "library2", url: "https://github.com/x/y.git", sha: a },
  { name: "acme", url: "https://github.com/acme/agents.git", path: "mods", sha: b },
] };
const catalog = [kernel, { name: "scout", marketplace: "acme", source: { url: "https://github.com/acme/agents.git" }, revision: b }, { name: "kernel-thing" }];

describe("marketplacesOf", () => {
  it("lists only the sources you added and never reads a built-in one", async () => {
    const asked: string[] = [];
    const resolve: Resolve = async (repo) => (asked.push(repo), { sha: c, date: "" });
    const { marketplaces } = await marketplacesOf(catalog, resolve, yes);
    expect(marketplaces.map((m) => m.name)).toEqual(["library2", "acme"]);
    expect(new Set(asked)).toEqual(new Set(["acme/agents", "x/y"]));
  });

  it("is newer only when the folder changed since the pin, not when the repository moved on", async () => {
    // The newest commit touching mods/ is c; as of the pin it is also c, so the pin (b, later than c's parent history) is current.
    const same: Resolve = async () => ({ sha: c, date: "" });
    expect((await marketplacesOf(catalog, same, yes)).marketplaces[1]!.newer).toBe(false);
    const moved: Resolve = async (_r, o) => ({ sha: o?.at ? a : c, date: "" });
    const [row] = (await marketplacesOf(catalog, moved, yes)).marketplaces.slice(1);
    expect(row!.newer).toBe(true);
    expect(row!.latest!.sha).toBe(c);
  });

  it("is not newer when the newest folder commit does not build on the pin", async () => {
    const moved: Resolve = async (_r, o) => ({ sha: o?.at ? a : c, date: "" });
    expect((await marketplacesOf(catalog, moved, async () => false)).marketplaces.every((m) => !m.newer)).toBe(true);
  });

  it("asks only about its own folder", async () => {
    const seen: (string | undefined)[] = [];
    await marketplacesOf(catalog, async (_r, o) => (seen.push(o?.path), { sha: c, date: "" }));
    expect(seen.filter(Boolean)).toEqual(["mods", "mods"]);
  });
});
