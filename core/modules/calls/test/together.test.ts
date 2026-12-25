// Our own words and the call's captions becoming one line for each thing said, with nothing lost and nothing twice.
import { expect, test } from "bun:test";
import { together } from "../service/src/hear/together.ts";

const TOM = { ref: "p/1", name: "Tom" };
const ANA = { ref: "p/2", name: "Ana" };

function call(people = [TOM, ANA], pair?: number) {
  let t = 100_000;
  const state = { up: true, busy: false };
  const lines = new Map<string, string>();
  const order: string[] = [];
  const refs: (string | undefined)[] = [];
  const x = together({
    name: "Aiden", people: () => people, pair: () => pair, hearing: { up: () => state.up, busy: () => state.busy }, now: () => t, drop: () => {},
    tell: (l) => {
      if (!l.final) return;
      if (!lines.has(l.line)) order.push(l.line);
      refs.push(l.person.ref);
      lines.set(l.line, `${l.person.name}: ${l.text}`);
    },
  });
  return {
    state, refs, said: () => order.map((l) => lines.get(l)),
    wait: (ms: number) => { for (const end = t + ms; t < end; x.captions([])) t += 250; },
    caption: (line: string, person: { ref?: string; name: string }, text: string, final = false) => x.captions([{ line, person, text, final }]),
    /** Said over the last `ms`, half a second ago. */
    words: (text: string, ms = 2_000) => x.words({ from: t - 500 - ms, to: t - 500, text }),
    end: x.end,
  };
}

test("each thing said is one line: our words, with the speaker the captions show", () => {
  const c = call();
  c.caption("a", TOM, "Aiden");
  c.words("Aiden, what's the pricing for on-ramp?");
  expect(c.said()).toEqual(["Tom: Aiden, what's the pricing for on-ramp?"]);
  c.caption("a", TOM, "Aiden, what's the pricing for on ramp");
  c.wait(1_500);
  c.caption("a", TOM, "Aiden, what's the pricing for on ramp", true);
  expect(c.said()).toHaveLength(1);
});

test("a caption that lost most of the words adds nothing, and one we did not hear is kept", () => {
  const c = call();
  c.caption("a", TOM, "Aiden.");
  c.words("Aiden, remind me to send Dana the budget on Friday.");
  c.wait(1_500);
  c.caption("a", TOM, "Aiden.", true);
  c.wait(8_000);
  c.caption("b", ANA, "I'll take the launch post", true);
  expect(c.said()).toEqual(["Tom: Aiden, remind me to send Dana the budget on Friday.", "Ana: I'll take the launch post"]);
});

test("the name counts when either caught it, even when the caption shows it later", () => {
  const c = call();
  c.caption("a", TOM, "Aiden what's on");
  c.words("Even, what's on my calendar tomorrow?");
  expect(c.said()).toEqual(["Tom: Aiden, what's on my calendar tomorrow?"]);
  c.wait(10_000);
  c.caption("b", ANA, "tell us");
  c.words("Even, tell us about the launch.");
  c.caption("b", ANA, "Aiden tell us about the launch", true);
  expect(c.said()[1]).toBe("Ana: Aiden, tell us about the launch.");
  c.wait(10_000);
  c.caption("c", TOM, "Aiden what is the plan");
  c.words("Whats the plan?");
  expect(c.said()[2]).toBe("Tom: Aiden, Whats the plan?");
});

test("a name said before is not carried into what the same person says next", () => {
  const c = call();
  c.caption("a", TOM, "Aiden can you hear this");
  c.words("Aiden, can you hear this?");
  c.wait(3_000);
  c.caption("a", TOM, "Aiden can you hear this I think we should ship it");
  c.words("I think we should ship it.");
  expect(c.said()[1]).toBe("Tom: I think we should ship it.");
});

test("two people at once are told apart by their words, and an unshown speaker is waited for", () => {
  const c = call();
  c.caption("a", TOM, "we could move it to Friday");
  c.caption("b", ANA, "Aiden who owns the launch");
  c.words("Aiden, who owns the launch?");
  expect(c.said()).toEqual(["Ana: Aiden, who owns the launch?"]);
  c.wait(10_000);
  c.words("Let's go with the second option.");
  expect(c.said()).toHaveLength(1);
  c.caption("c", TOM, "let's go with the");
  expect(c.said()[1]).toBe("Tom: Let's go with the second option.");
  c.wait(10_000);
  c.words("Nobody's caption ever shows this.");
  c.wait(3_000);
  expect(c.said()[2]).toBe("Someone: Nobody's caption ever shows this.");
});

test("alone with one person, it is them without waiting for a caption", () => {
  const c = call([TOM], 0);
  c.words("Aiden, leave.", 800);
  c.caption("a", { name: "Tom" }, "Aiden leave", true);
  expect(c.said()).toEqual(["Tom: Aiden, leave."]);
  // One tile shown is not one person there, and whoever left a moment ago may have said it.
  for (const since of [undefined, 99_500]) {
    const d = call([TOM], since);
    d.words("Yes, share it.", 800);
    d.wait(3_000);
    expect(d.said()).toEqual(["Someone: Yes, share it."]);
  }
});

test("words carry a person's id only when enough of what their caption shows is in them", () => {
  const c = call();
  c.caption("a", TOM, "yes I think we should wait for the numbers");
  c.words("Yes, share it.", 800);
  expect([c.said(), c.refs]).toEqual([["Tom: Yes, share it."], [undefined]]);
  c.wait(10_000);
  c.caption("b", ANA, "yes share");
  c.words("Yes, share it.", 800);
  c.wait(10_000);
  // One word of hers in somebody else's sentence.
  c.caption("c", ANA, "yes");
  c.words("Yes, I would share all of it with them.");
  c.wait(10_000);
  c.caption("d", ANA, "what does Ann");
  c.words("Aiden, what does Ann earn at the moment?");
  expect(c.refs.slice(1)).toEqual([ANA.ref, undefined, ANA.ref]);
});

test("the same short words from two people are both kept, and those of an unshown speaker are kept, each as its own person", () => {
  const c = call();
  c.caption("a", TOM, "sounds good");
  c.words("Sounds good.", 800);
  c.caption("b", ANA, "Sounds good", true);
  expect(c.said()).toEqual(["Tom: Sounds good.", "Ana: Sounds good"]);
  c.wait(10_000);
  c.words("Uh.", 300);
  c.words("Aiden, leave.", 800);
  c.wait(3_000);
  expect(c.said().slice(2)).toEqual(["Someone: Uh.", "Someone: Aiden, leave."]);
});

test("without our own hearing the captions are told as they come", () => {
  const c = call();
  c.state.up = false;
  c.caption("a", TOM, "Aiden, leave", true);
  expect(c.said()).toEqual(["Tom: Aiden, leave"]);
  // Our hearing is back in time for the same words: they are not said twice.
  c.state.up = true;
  c.words("Aiden, leave.", 800);
  c.wait(3_000);
  expect(c.said()).toEqual(["Tom: Aiden, leave"]);
  c.wait(10_000);
  c.state.up = false;
  c.caption("n", TOM, "Aiden, send Dana the notes", true);
  c.state.up = true;
  c.words("Aiden, send Dana the notes tomorrow.");
  expect(c.said().slice(1)).toEqual(["Tom: Aiden, send Dana the notes tomorrow."]);
  c.wait(10_000);
  c.caption("b", ANA, "and what is next");
  c.words("And what is next?");
  expect(c.said()[2]).toBe("Ana: And what is next?");
});

test("a finished caption waits for our words of it, and is kept when they never come", () => {
  const c = call();
  c.state.busy = true;
  c.caption("a", TOM, "Aiden what is", true);
  expect(c.said()).toEqual([]);
  c.words("Aiden, what is the plan for Friday?");
  expect(c.said()).toEqual(["Tom: Aiden, what is the plan for Friday?"]);
  c.wait(10_000);
  c.caption("b", ANA, "yes on Monday", true);
  c.wait(4_500);
  expect(c.said()[1]).toBe("Ana: yes on Monday");
});
