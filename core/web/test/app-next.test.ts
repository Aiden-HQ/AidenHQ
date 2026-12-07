import { expect, test } from "bun:test";
import { appNext } from "../src/Accounts";

test("the gate's return path is followed only when it stays on this origin", () => {
  expect(appNext(`#/sign-in?next=${encodeURIComponent("/mcp/apps/x/.auth?state=a&b=c")}`)).toBe("/mcp/apps/x/.auth?state=a&b=c");
  expect(appNext("#/sign-in?next=%2F%2Fevil.example")).toBeUndefined();
  expect(appNext("#/sign-in?next=https%3A%2F%2Fevil.example")).toBeUndefined();
  expect(appNext("#/sign-in?next=%2F%5Cevil.example")).toBeUndefined();
  expect(appNext("#/tasks")).toBeUndefined();
  expect(appNext("#/sign-in?next=%E0%A4%A")).toBeUndefined();
});
