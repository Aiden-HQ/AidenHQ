import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    notes: {
      notes_list: () => ["first note"],
      notes_add: (input) => ({ added: input }),
      notes_owner_only: (input) => ({ added: input }),
    },
  },
});
