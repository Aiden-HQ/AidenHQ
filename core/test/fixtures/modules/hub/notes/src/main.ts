import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    notes: {
      notes_list: async (_input, ctx) => (await ctx.db.query("select text from notes order by id")).rows.map((r) => r.text),
      notes_add: async (input, ctx) => {
        const text = typeof input === "object" && input !== null && "text" in input && typeof input.text === "string" ? input.text : "";
        await ctx.db.query("insert into notes (text) values ($1)", [text]);
        return { added: text };
      },
    },
  },
});
