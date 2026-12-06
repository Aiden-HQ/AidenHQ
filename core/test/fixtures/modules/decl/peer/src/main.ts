import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    peer: {
      peer_read: () => "peer",
      peer_points: (_input, ctx) => ctx.host("points.read", { point: "notes" }),
      peer_write: () => "written",
    },
  },
});
