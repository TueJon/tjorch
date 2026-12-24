import { beforeEach, describe, expect, it } from "vitest";
import { SCREEN, type Chunk } from "@tjorch/core";
import { Screens, type Screen } from "../src/screens.js";

let sent: Chunk[];
let screens: Screens;
beforeEach(() => {
  sent = [];
  screens = new Screens((chunk) => sent.push(chunk));
});

const seen = (id: number) => sent.filter((chunk) => chunk.id === id).map(({ data }) => data).join("");

/** The screen of a program, which prints what it is told to. */
function program(run: string) {
  let listener = (_: string) => {};
  let size = { cols: 80, rows: 24 };
  const state = { print: (data: string) => listener(data), typed: "", paused: false, held: "" };
  const screen: Screen = {
    size: () => size,
    onData: (told) => void (listener = told),
    write: (data) => void (state.typed += data),
    resize: (to) => void (size = to),
    pause: () => void (state.paused = true),
    resume: () => {
      const { held } = state;
      Object.assign(state, { paused: false, held: "" });
      if (held) listener(held);
    },
  };
  screens.expect(run);
  return Object.assign(state, { open: () => screens.opened(run, screen) });
}
const opened = (run = "r") => {
  const it = program(run);
  it.open();
  return it;
};

describe("a screen", () => {
  it("is shown as soon as its program has started, to somebody who came before", async () => {
    const it = program("r");
    const size = screens.show(1, "r");
    it.open();
    it.print("hello");
    expect(await size).toEqual({ cols: 80, rows: 24 });
    expect(seen(1)).toBe("hello");
  });

  it("whose program never starts is refused with the reason", async () => {
    program("r");
    const size = screens.show(1, "r");
    screens.ended("r", "could not start: no such agent");
    await expect(size).rejects.toThrow("could not start: no such agent");
    expect(screens.has("r")).toBe(false);
  });

  it("begins with the end of what was printed before, which is sent before its size", async () => {
    const it = opened();
    it.print("lost " + "x".repeat(SCREEN));
    const size = screens.show(1, "r").then(() => seen(1).length);
    expect(await size).toBe(SCREEN);
    expect(seen(1)).not.toContain("lost");
  });

  it("is shown once at a time: whoever comes later takes its place", async () => {
    const it = program("r");
    const first = screens.show(1, "r");
    const second = screens.show(2, "r");
    await expect(first).rejects.toThrow("nobody looks");
    it.open();
    await second;
    it.print("hello");
    expect([seen(1), seen(2)]).toEqual(["", "hello"]);
  });

  it("has its program wait while too much is on its way, and goes on in pieces", () => {
    const it = opened();
    void screens.show(1, "r");
    const text = Array.from({ length: SCREEN / 4 }, (_, i) => String(i % 10_000).padStart(4, "0")).join("");
    it.print(text);
    expect(it.paused).toBe(false);
    it.print("more");
    expect(it.paused).toBe(true);
    expect(Math.max(...sent.map(({ data }) => data.length))).toBeLessThanOrEqual(64 * 1024);
    expect(seen(1)).toBe(text);
    screens.hear({ type: "more", id: 1, length: sent[0]!.data.length });
    expect(it.paused).toBe(false);
    expect(seen(1)).toBe(`${text}more`);
  });

  it("lets its program go on when nobody looks any more", () => {
    for (const leave of [() => screens.hear({ type: "close", id: 1 }), () => screens.lost(), () => void screens.show(2, "r")]) {
      const it = opened();
      void screens.show(1, "r");
      it.print("x".repeat(SCREEN + 1));
      expect(it.paused).toBe(true);
      leave();
      sent = [];
      it.print("y");
      expect(seen(1)).toBe("");
    }
  });

  it("sends all before its end is said, whether it is taken or not", () => {
    const it = opened();
    void screens.show(1, "r");
    it.print("x".repeat(3 * SCREEN));
    expect(seen(1)).toHaveLength(SCREEN);
    it.held = "the last words";
    screens.flush("r");
    expect(seen(1)).toBe(`${"x".repeat(3 * SCREEN)}the last words`);
  });

  it("takes keys and sizes, and is not moved by a word for a screen that is gone", async () => {
    const it = opened();
    void screens.show(1, "r");
    screens.hear({ type: "input", run: "r", data: "ls" });
    screens.hear({ type: "resize", run: "r", size: { cols: 100, rows: 30 } });
    screens.hear({ type: "input", run: "gone", data: "rm" });
    screens.hear({ type: "more", id: 9, length: 5 });
    screens.hear({ type: "close", id: 9 });
    expect(it.typed).toBe("ls");
    expect(await screens.show(2, "r")).toEqual({ cols: 100, rows: 30 });
  });
});
