import { expect, test } from "bun:test";
import { appNext } from "../src/Accounts";

const here = "https://board.example.com";
const next = (v: string) => `#/sign-in?next=${encodeURIComponent(v)}`;

test("the gate's return path is followed only to the handoff on this origin, as the browser resolves it", () => {
  expect(appNext(next("/auth/app-handoff?to=https%3A%2F%2Fa.example.com&state=ab"), here)).toBe("/auth/app-handoff?to=https%3A%2F%2Fa.example.com&state=ab");
  expect(appNext(next("//evil.example/auth/app-handoff"), here)).toBeUndefined();
  expect(appNext(next("https://evil.example/auth/app-handoff"), here)).toBeUndefined();
  expect(appNext(next("/\\evil.example/auth/app-handoff"), here)).toBeUndefined();
  // Tabs and newlines the browser strips can't smuggle another host past the check.
  expect(appNext(next("/\t/evil.example/auth/app-handoff"), here)).toBeUndefined();
  expect(appNext(next("/tasks"), here)).toBeUndefined();
  expect(appNext("#/tasks", here)).toBeUndefined();
  expect(appNext("#/sign-in?next=%E0%A4%A", here)).toBeUndefined();
});
