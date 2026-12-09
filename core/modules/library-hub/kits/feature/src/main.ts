import { defineModule } from "@aidenhq/core-sdk";

// The board page the manifest declares (`pages.home`), as an MCP Apps view: the host refuses a module whose declared page
// nothing serves. The frame inlines its shared bridge and styles at the two markers; start() is the bridge's handshake.
const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kit</title>
<style>/*kit:css*/</style></head>
<body><main><h1>Kit</h1><p>The kit's notes live here.</p></main>
<script>/*kit:js*/
start("kit", () => {});</script></body>
</html>
`;

export default defineModule({
  tools: {
    // Quoted: build_kit serves this kit under the builder's module name, which may hold a hyphen.
    "kit": {
      kit_list: () => ["first note"],
      kit_points: (_input, ctx) => ctx.host("points.read", { point: "notes" }),
      kit_note: (input) => ({ noted: input }),
    },
  },
  ops: {
    // `page:home`, the page the frame asks for.
    page: (rest) => {
      if (rest !== "home") throw new Error(`no page ${rest}`);
      return { contents: [{ uri: "ui://kit/page", mimeType: "text/html;profile=mcp-app", text: PAGE }] };
    },
  },
});
