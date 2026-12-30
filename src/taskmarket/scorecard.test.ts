import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {expect, it} from "vitest";
import {juryProgram} from "./bradbury.js";

it("keeps the staged scorecard deployable without changing executable code or prompt strings", () => {
  const program = juryProgram("proposal-review/v3");
  const source = readFileSync("contracts/taskmarket_scorecard.py", "utf8");
  // A larger 40.5 kB program reverted during estimation on Bradbury.
  expect(program.byteLength).toBeLessThanOrEqual(38_500);
  expect(program.toString().split("\n")[0]).toBe(source.split("\n")[0]);
  // Fail if a future indented '#' inside a multiline literal is removed.
  execFileSync("python3", ["-c", [
    "import ast, json, sys",
    "a, b = json.load(sys.stdin)",
    "assert ast.dump(ast.parse(a)) == ast.dump(ast.parse(b))",
  ].join("\n")], {input:JSON.stringify([source,program.toString()])});
});
