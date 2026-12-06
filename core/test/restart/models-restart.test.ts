import { expect, test } from "bun:test";
import { createModels, createOpenRouter } from "../../src/models/index.ts";
import { answer, fakeServer, listed } from "../fake-openrouter.ts";

test(
  "slow first event is not cut",
  async () => {
    const or = fakeServer({ models: { data: [listed("~deepseek/deepseek-flash-latest")] } });
    const models = createModels({
      providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url })],
      active: () => undefined,
      log: () => undefined,
    });
    try {
      or.reply({ firstEventMs: 11_000, events: answer("late but fine", { cost: 0.002 }) });
      const log: string[] = [];
      const r = await models.turn(
        { model: "~deepseek/deepseek-flash-latest", effort: "high", instructions: "", input: [], tools: [], affinity: "a1", maxOutput: 4096 },
        { signal: new AbortController().signal, effectKey: "k", stamp: async () => undefined, release: async () => void log.push("release") },
      );
      expect(or.requests).toHaveLength(1);
      expect(r.value).toMatchObject({ kind: "final", text: "late but fine" });
      expect(r.receipt.costUsd).toBe(0.002);
      expect(log).toEqual([]);
    } finally {
      models.close();
      await or.stop();
    }
  },
  { timeout: 20_000 },
);
