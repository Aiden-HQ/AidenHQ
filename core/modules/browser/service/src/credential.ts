import { readFileSync } from "node:fs";

export const PORT = 8080;

/** The header every request must carry: the install's credential, which only the kernel and this service can read. */
export function authorization(): string {
  const token = readFileSync("/run/secrets/credential", "utf8").trim();
  if (!token) throw new Error("the credential is empty");
  return `Bearer ${token}`;
}
