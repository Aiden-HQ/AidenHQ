import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    // Quoted: build_kit serves this kit under the builder's module name, which may hold a hyphen.
    "kit": {
      kit_list: () => ["first note"],
      kit_points: (_input, ctx) => ctx.host("points.read", { point: "notes" }),
      kit_note: (input) => ({ noted: input }),
    },
  },
});
