// Whether this browser can sign in at an app's door: a local door is plain http on loopback, which keeps no Secure cookie in some
// browsers (Safari).

/** An app's door on this machine: `http://<name>.localhost:<port>`. */
export const isLocalDoor = (url?: string): boolean => !!url && /^http:\/\/[a-z][a-z0-9-]*\.localhost:\d+\/?$/.test(url);

let secureOnHttp: boolean | undefined;
/** Does this browser keep a Secure cookie on this plain-http page (the board on loopback)? Checked once, with a throwaway cookie. */
export function keepsSecureCookies(): boolean {
  if (secureOnHttp !== undefined) return secureOnHttp;
  if (typeof document === "undefined" || location.protocol !== "http:") return (secureOnHttp = true);
  const probe = "aidenhq-secure-probe";
  document.cookie = `${probe}=1; Path=/; Secure; SameSite=Strict; Max-Age=5`;
  secureOnHttp = document.cookie.split("; ").includes(`${probe}=1`);
  document.cookie = `${probe}=; Path=/; Secure; SameSite=Strict; Max-Age=0`;
  return secureOnHttp;
}
