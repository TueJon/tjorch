import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const text = readFileSync(`${root}docs/requirements.md`, "utf8");

/** The titles of every test file, each with that of its `describe`. */
function titles(): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const pkg of readdirSync(`${root}packages`)) {
    let names: string[] = [];
    try {
      names = readdirSync(`${root}packages/${pkg}/test`).filter((n) => n.endsWith(".test.ts"));
    } catch {
      continue; // a package without tests
    }
    for (const name of names) {
      let group = "";
      const found: string[] = [];
      for (const [, kind, , title] of readFileSync(`${root}packages/${pkg}/test/${name}`, "utf8").matchAll(/^\s*(describe|it)\b.*?\((["'`])(.+?)\2, /gm)) {
        if (kind === "describe") group = title!;
        else found.push(`${group} ${title}`);
      }
      files.set(name.replace(/^engine\.|\.test\.ts$/g, ""), found);
    }
  }
  return files;
}

describe("docs/requirements.md", () => {
  const rows = [...text.matchAll(/^\| (\d+) \| .+? \| (.+) \|$/gm)].map(([, number, answer]) => ({ number: Number(number), answer: answer! }));

  it("answers each of the 167 requirements once", () => {
    expect(rows.map((r) => r.number).sort((a, b) => a - b)).toEqual(Array.from({ length: 167 }, (_, i) => i + 1));
    expect(rows.filter((r) => !/^\*\*(Yes|Differently|Plugin|No)\*\*/.test(r.answer))).toEqual([]);
  });

  it("gives a test or an explanation with every yes, and an explanation with everything else", () => {
    expect(rows.filter(({ answer }) => (answer.startsWith("**Yes**") ? !/ › |^\*\*Yes\*\*: /.test(answer) : !answer.startsWith("**Plugin**") && !/^\*\*\w+\*\*: /.test(answer)))).toEqual([]);
  });

  it("names only tests that exist", () => {
    const files = titles();
    const missing = [...text.matchAll(/`([\w.-]+) › ([^`]+)`/g)].filter(([, file, title]) => !(files.get(file!) ?? []).some((t) => t.includes(title!)));
    expect(missing.map((m) => m[0]).filter((m) => m !== "`file › title`")).toEqual([]);
  });
});
