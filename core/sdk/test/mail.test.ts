import { expect, test } from "bun:test";
import { automatedMail } from "../src/mail.ts";

const headers = (o: Record<string, string>) => (n: string) => Object.entries(o).find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1];

test("automatedMail names the first class that applies, from headers then the sender", () => {
  const cases: [Record<string, string>, string, boolean, string | undefined][] = [
    [{ "List-Unsubscribe": "<x>" }, "ada@x.com", false, "list"],
    [{ "list-id": "<x>" }, "ada@x.com", false, "list"],
    [{ Precedence: "bulk" }, "ada@x.com", false, "bulk"],
    [{ Precedence: " Junk" }, "ada@x.com", false, "bulk"],
    [{ Precedence: "list" }, "ada@x.com", false, "bulk"],
    [{ "Auto-Submitted": "auto-generated" }, "ada@x.com", false, "auto"],
    [{ "Auto-Submitted": "no" }, "ada@x.com", false, undefined],
    [{}, "no-reply@x.com", false, "no-reply"],
    [{}, "alerts@x.com", false, "no-reply"],
    [{}, "team.notifications@x.com", false, "no-reply"],
    [{}, "ada@x.com", false, undefined],
    // A group delivery to an agent's own address is a person's mail to a list: list headers and `Precedence: list` do not make it automated.
    [{ "List-Id": "<x>", Precedence: "list" }, "ada@x.com", true, undefined],
    [{ Precedence: "bulk" }, "ada@x.com", true, "bulk"],
    [{}, "noreply@x.com", true, "no-reply"],
  ];
  for (const [h, from, keepLists, want] of cases) expect(automatedMail(headers(h), from, keepLists) as string | undefined).toBe(want);
});
