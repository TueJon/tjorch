// What a turn prints is kept in a file on the machine of its runner, and read from there page by page.
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Entry } from "@tjorch/core";
import { Outputs } from "../src/index.js";

function setup(options?: ConstructorParameters<typeof Outputs>[1]) {
  const directory = mkdtempSync(join(tmpdir(), "tjorch-output-"));
  return { outputs: new Outputs(directory, options), directory, file: join(directory, "1.jsonl") };
}
const numbers = ({ entries }: { entries: Entry[] }) => entries.map((entry) => entry.seq);
const texts = ({ entries }: { entries: Entry[] }) => entries.map((entry) => "text" in entry && entry.text);
const never = new Promise(() => {});

describe("the output of a turn", () => {
  it("is read piece by piece, whole lines only, and goes on when the file grows", async () => {
    const { outputs, file } = setup();
    expect(await outputs.read(1, 0, 0)).toEqual({ entries: [], at: 0 });
    const line = (seq: number) => JSON.stringify({ seq, type: "text", text: "ü".repeat(5000) }) + "\n";
    writeFileSync(file, Array.from({ length: 100 }, (_, i) => line(i + 1)).join("") + '{"seq": 101, "ty');
    const seen: number[] = [];
    let page = await outputs.read(1, 2, 0);
    for (; page.entries.length; page = await outputs.read(1, seen.at(-1)!, page.at)) {
      expect(page.entries.length).toBeLessThan(40);
      seen.push(...numbers(page));
    }
    expect(seen).toEqual(Array.from({ length: 98 }, (_, i) => i + 3));
    appendFileSync(file, 'pe": "text"}\n' + line(102));
    expect(numbers(await outputs.read(1, 100, page.at))).toEqual([101, 102]);
  });

  it("has an entry that is longer than a piece whole, and passes over a line that a crash has cut off", async () => {
    const { outputs, file } = setup();
    const long = "ü".repeat(400_000);
    writeFileSync(file, `{"seq": 1, "te\n${JSON.stringify({ seq: 2, type: "text", text: long })}\n`);
    expect(texts(await outputs.read(1, 0, 0))).toEqual([long]);
  });

  it("is handed on without the rest of a line of many megabytes, which says so and stays in the file", async () => {
    const { outputs, file } = setup();
    const entry = (seq: number, more: object) => JSON.stringify({ seq, at: "2026-01-01T00:00:00Z", ...more }) + "\n";
    writeFileSync(file, entry(1, { type: "text", text: "ü".repeat(3_000_000) }) + entry(2, { type: "raw", line: "x".repeat(2_000_000) }) + entry(3, { type: "text", text: "after it" }));
    const [first, second, third] = [await outputs.read(1, 0, 0), await outputs.read(1, 1, 0), await outputs.read(1, 2, 0)].map(({ entries }) => entries[0]!);
    expect(first).toEqual({ seq: 1, at: "2026-01-01T00:00:00Z", type: "text", text: `${"ü".repeat(100_000)}\n… (3 MB; all of it is in the file of this turn)` });
    expect(second).toMatchObject({ seq: 2, type: "text", text: expect.stringMatching(/x\n… \(2 MB; all of it is in the file of this turn\)$/) });
    expect(third).toMatchObject({ seq: 3, text: "after it" });
  });

  it("comes to whoever waits as soon as there is some, and not at all once the turn is over or the wait is", async () => {
    const { outputs } = setup();
    const recorder = outputs.record(1);
    const waiting = outputs.read(1, 0, 0, never);
    recorder.write({ type: "text", text: "one" });
    const page = await waiting;
    expect(texts(page)).toEqual(["one"]);
    let end = () => {};
    const ended = outputs.read(1, 1, page.at, new Promise<void>((resolve) => (end = resolve)));
    end();
    expect(await ended).toEqual({ entries: [], at: page.at });
    const hasty = setup({ waitMs: 20 });
    hasty.outputs.record(1);
    expect(await hasty.outputs.read(1, 0, 0, never)).toEqual({ entries: [], at: 0 });
  });

  it("can be read while the turn runs although the disk does not take it", async () => {
    const { outputs, directory } = setup();
    chmodSync(directory, 0o555);
    const recorder = outputs.record(1);
    const waiting = outputs.read(1, 0, 0, never);
    recorder.write({ type: "text", text: "one" });
    expect(texts(await waiting)).toEqual(["one"]);
    recorder.write({ type: "text", text: "two" });
    await recorder.close();
    outputs.forget(1);
    expect(texts(await outputs.read(1, 1, 0))).toEqual(["two"]);
  });

  it("begins anew with a turn that has the number of an earlier one", async () => {
    const { outputs, file } = setup();
    writeFileSync(file, `${JSON.stringify({ seq: 1, type: "text", text: "of a turn that nobody knows any more" })}\n`);
    const recorder = outputs.record(1);
    expect(await outputs.read(1, 0, 0)).toEqual({ entries: [], at: 0 });
    recorder.write({ type: "text", text: "mine" });
    await recorder.close();
    expect(texts(await outputs.read(1, 0, 0))).toEqual(["mine"]);
  });

  it("goes so many days after the end of its turn, and that of a turn that still runs stays", async () => {
    const directory = join(mkdtempSync(join(tmpdir(), "tjorch-output-")), "turns");
    const outputs = new Outputs(directory);
    await outputs.drop(30); // there is no directory yet
    mkdirSync(directory);
    outputs.record(3);
    for (const name of ["1.jsonl", "2.jsonl", "3.jsonl", "notes.txt"]) writeFileSync(join(directory, name), "");
    const days = (n: number) => new Date(Date.now() - n * 86_400_000);
    for (const [name, ago] of [["1.jsonl", 31], ["2.jsonl", 29], ["3.jsonl", 31], ["notes.txt", 31]] as const) utimesSync(join(directory, name), days(ago), days(ago));
    await outputs.drop(30);
    expect(readdirSync(directory).sort()).toEqual(["2.jsonl", "3.jsonl", "notes.txt"]);
  });

  it("is looked for under a number and nothing else", async () => {
    await expect(setup().outputs.read("../secrets" as never, 0, 0)).rejects.toThrow("not the number of a turn");
  });
});
