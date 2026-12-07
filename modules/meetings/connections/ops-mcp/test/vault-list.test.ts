import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { fitListingPage } from "../src/mcp/tools.js";
import { sha256 } from "../src/util/ids.js";
import { Vault } from "../src/vault/vault.js";
import { makeEnv, writeAt } from "./helpers.js";

describe("vault listing", () => {
  it("lists a note edited without a text match, with mtime, size and hash", () => {
    const env = makeEnv();
    const content = "# Quiet note\n\nNo mention of the query anywhere.\n";
    writeAt(join(env.vault, "Projects", "Quiet.md"), content, "2026-11-20T09:15:00Z");
    writeAt(join(env.vault, "Meetings", "Standup.md"), "standup\n", "2026-11-19T08:00:00Z");
    const vault = new Vault(env.cfg.vault);

    expect(vault.search("zzz-no-match")).toEqual([]);
    const all = vault.list({ hash: true }).entries;
    expect(all.map((e) => e.path)).toEqual(["Meetings/Standup.md", "Projects/Quiet.md"]);
    expect(all[1]).toEqual({
      path: "Projects/Quiet.md",
      mtime: "2026-11-20T09:15:00.000Z",
      size: Buffer.byteLength(content),
      hash: sha256(content),
    });
    const plain = vault.list().entries;
    expect(plain[1]).toEqual({ path: "Projects/Quiet.md", mtime: "2026-11-20T09:15:00.000Z", size: Buffer.byteLength(content) });
  });

  it("filters by mtime with since and pages with limit and after", () => {
    const env = makeEnv();
    writeAt(join(env.vault, "Projects", "Old.md"), "old\n", "2026-11-01T00:00:00Z");
    writeAt(join(env.vault, "Projects", "New.md"), "new\n", "2026-11-20T00:00:00Z");
    writeAt(join(env.vault, "Meetings", "Mid.md"), "mid\n", "2026-11-10T00:00:00Z");
    const vault = new Vault(env.cfg.vault);

    expect(vault.list({ since: "2026-11-10T00:00:00Z" }).entries.map((e) => e.path)).toEqual(["Meetings/Mid.md", "Projects/New.md"]);
    expect(vault.list({ since: "2026-11-10T00:00:01Z" }).entries.map((e) => e.path)).toEqual(["Projects/New.md"]);

    const first = vault.list({ limit: 1 });
    expect(first.entries.map((e) => e.path)).toEqual(["Meetings/Mid.md"]);
    expect(first.more).toBe(true);
    const second = vault.list({ limit: 1, after: first.entries[0]!.path });
    expect(second.entries.map((e) => e.path)).toEqual(["Projects/New.md"]);
    expect(second.more).toBe(true);
    expect(vault.list({ limit: 10 }).more).toBe(false);
    expect(() => vault.list({ since: "not an instant" })).toThrow(/ISO 8601/);
  });

  it("keeps Personal, hidden paths and symlinks out of the listing", () => {
    const env = makeEnv();
    writeAt(join(env.vault, "Projects", "Kept.md"), "kept\n");
    writeAt(join(env.vault, "Personal", "Diary.md"), "private\n");
    writeAt(join(env.vault, "Projects", ".hidden", "Secret.md"), "secret\n");
    writeAt(join(env.vault, "Projects", ".dotted.md"), "secret\n");
    mkdirSync(join(env.vault, "Personal", "nested"), { recursive: true });
    writeAt(join(env.vault, "Personal", "nested", "Deep.md"), "private\n");
    symlinkSync(join(env.vault, "Personal"), join(env.vault, "Projects", "sneaky"));

    const vault = new Vault(env.cfg.vault);
    expect(vault.list().entries.map((e) => e.path)).toEqual(["Projects/Kept.md"]);
  });
});

describe("listing page budget", () => {
  const entry = (path: string): { path: string; mtime: string; size: number } => ({ path, mtime: "2026-11-20T00:00:00.000Z", size: 12 });

  it("trims a page of wide names under the token budget even when its character count fits", () => {
    const entries = Array.from({ length: 100 }, (_, i) => entry(`Projects/会議メモ-${String(i).padStart(3, "0")}-長い日本語のノート名.md`));
    const page = fitListingPage(entries, false);
    const text = JSON.stringify(page, null, 2);
    expect(text.length).toBeLessThanOrEqual(7000);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(7800);
    expect(page.entries.length).toBeGreaterThan(0);
    expect(page.next).toBe(page.entries[page.entries.length - 1]!.path);
  });

  it("keeps a small ASCII page whole", () => {
    const entries = [entry("Meetings/A.md"), entry("Projects/B.md")];
    expect(fitListingPage(entries, false)).toEqual({ entries });
  });
});
