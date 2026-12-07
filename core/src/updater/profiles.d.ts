// The kernel container's security profiles are embedded as text, so the compiled updater carries them.
declare module "*.apparmor" {
  const text: string;
  export default text;
}
declare module "*.seccomp" {
  const text: string;
  export default text;
}
declare module "*.sh" {
  const text: string;
  export default text;
}
