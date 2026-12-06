import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    kit: {
      kit_list: () => ["first note"],
      kit_points: (_input, ctx) => ctx.host("points.read", { point: "notes" }),
      kit_note: (input) => ({ noted: input }),
    },
  },
});
