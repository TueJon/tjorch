import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endMarked, markersOf, signalMarked, supervise } from "../src/process.js";
import { alive, SETSID, sleep } from "./helpers.js";

// As on a Mac, where nothing but `ps` shows the environment of other processes.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, existsSync: (path: string) => path !== "/proc/self/environ" && fs.existsSync(path) };
});

const started: ChildProcess[] = [];
afterEach(() => started.splice(0).forEach((child) => child.kill("SIGKILL")));
const begin = async (command: string, args: string[], env: Record<string, string>) => {
  const child = spawn(command, args, { env: { PATH: process.env.PATH, ...env }, detached: true, stdio: "ignore" });
  started.push(child);
  await new Promise((r) => child.once("spawn", r));
  return child;
};

describe("a machine without /proc", () => {
  it("finds what a turn has started by its mark, and ends only that", async () => {
    const mark = `ps-${process.pid}/one`;
    const own = await begin("sleep", ["30"], { FIRST: "a b", TJORCH_RUN: mark, LAST: "c" });
    const others = [await begin("sleep", ["30"], { TJORCH_RUN: `${mark}-more` }), await begin("sleep", ["30"], { NOTE: `TJORCH_RUN=${mark}` })];
    expect(await markersOf(null)).toEqual(expect.arrayContaining([mark, `${mark}-more`]));
    expect(await endMarked([mark])).toEqual({ killed: 1, left: [] });
    await sleep(50);
    expect([own, ...others].map(({ pid }) => alive(pid!))).toEqual([false, true, true]);
    await signalMarked(`${mark}-more`, "SIGTERM");
    await sleep(50);
    expect(others.map(({ pid }) => alive(pid!))).toEqual([false, true]);
  });

  it("ends a helper that moved to a session of its own", async () => {
    const lines: string[] = [];
    const { ended } = supervise({ command: "sh", args: ["-c", `${SETSID} sh -c 'echo $$; exec sleep 30' & sleep 0.5`], cwd: process.cwd(), env: { PATH: process.env.PATH! }, marker: `ps-${process.pid}/two`, stdin: null, killGraceMs: 1000, onLine: (line) => void lines.push(line) });
    expect(await ended).toEqual({ code: 0, signal: null });
    expect(Number(lines[0])).toBeGreaterThan(0);
    expect(alive(Number(lines[0]))).toBe(false);
  });
});
