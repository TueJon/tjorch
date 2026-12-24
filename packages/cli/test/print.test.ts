import { describe, expect, it } from "vitest";
import { entryText } from "../src/print.js";

const at = { seq: 1, at: "2026-01-01T00:00:00Z" };

describe("the output of a turn in a terminal", () => {
  it("shows a call and its result, whether they come together or one after the other", () => {
    expect(entryText({ ...at, type: "tool", name: "Bash", call: "a", input: { command: "ls" } })).toBe('$ Bash {"command":"ls"}');
    expect(entryText({ ...at, type: "tool", name: "Bash", call: "a", output: "a.txt", ok: true })).toBe("  a.txt");
    expect(entryText({ ...at, type: "tool", name: "shell", input: "npm test", output: "1 failed", ok: false })).toBe("$ shell npm test\n  failed: 1 failed");
  });

  it("shows what was changed in a file, where the agent tells of it", () => {
    expect(entryText({ ...at, type: "patch", files: [{ path: "a.ts", change: "edit", diff: "-a\n+b" }, { path: "b.ts", change: "add" }] })).toBe("~ edit a.ts\n-a\n+b\n~ add b.ts");
  });
});
