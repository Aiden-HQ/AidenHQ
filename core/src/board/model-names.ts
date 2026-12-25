// How the model picker words a model id: the module pages' picker (page-kit.js) reads these from `GET /api/models`.

const VENDORS: Record<string, string> = { openai: "OpenAI", deepseek: "DeepSeek", "x-ai": "xAI", "meta-llama": "Meta", mistralai: "Mistral", moonshotai: "Moonshot AI", "z-ai": "Z.ai" };
const VERSION = /^(v?\d+(\.\d+)*|\d{8})$/;
const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
const bare = (id: string) => id.replace(/^~/, "");

/** The vendor in the id, worded ("openai/..." is "OpenAI"); empty for an id with none. */
export function providerLabel(id: string): string {
  const [vendor = "", ...rest] = bare(id).split("/");
  return rest.length ? (VENDORS[vendor] ?? cap(vendor)) : "";
}

/** The id without version numbers and dates, so a model's versions are one family (the picker shows the newest and leaves the older to a search). */
export function familyOf(id: string): string {
  const [name = "", variant = ""] = bare(id).split(":");
  const [vendor = "", ...rest] = name.split("/");
  return `${vendor}/${rest.join("/").split("-").filter((t) => !VERSION.test(t)).join("-")}${variant && `:${variant}`}`;
}
