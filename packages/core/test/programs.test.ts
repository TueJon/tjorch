import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../src/", import.meta.url));

describe("the core", () => {
  it("starts no program: agents may be on another machine; only the copy of the database is made by a process of its own", () => {
    const starting = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && /["'](node:)?child_process["']|["']node-pty["']|@tjorch\/runner/.test(readFileSync(src + file, "utf8")));
    expect(starting).toEqual(["backup.ts"]);
  });
});
