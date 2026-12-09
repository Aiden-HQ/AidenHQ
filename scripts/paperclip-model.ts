// A model an Engineer's engine can run: a role the provider resolves at admission, or an id that carries the engine's prefix.
import { ROLE_ID } from "../kernel/sdk/src/provider.ts";

/** Whether an Engineer's model is a role or carries its engine's model prefix. */
export const engineTakesModel = (model: string, prefix: string) => ROLE_ID.test(model) || model.startsWith(prefix);
