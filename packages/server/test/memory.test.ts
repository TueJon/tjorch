// The memory of the server: how it is counted, when operators are warned, and what they are told after an end for lack of it.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryUse } from "@tjorch/client";
import { Engine, openDb } from "@tjorch/core";
import { Memory, readMemory } from "../src/memory.js";

const MB = 1024 * 1024;
const folder = () => mkdtempSync(join(tmpdir(), "tjorch-memory-"));

describe("the memory in use", () => {
  /** A group of processes as the kernel shows it. */
  const group = (path: string, max: number | "max", current: number, files: [active: number, inactive: number]) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "memory.max"), `${max === "max" ? max : max * MB}\n`);
    writeFileSync(join(path, "memory.current"), `${current * MB}\n`);
    writeFileSync(join(path, "memory.stat"), `anon 1\nfile 2\ninactive_file ${files[1] * MB}\nactive_file ${files[0] * MB}\nunevictable 5\n`);
  };

  it("is that of the container or service without the kernel's cache of files, and the tightest limit counts", () => {
    const root = folder();
    group(join(root, "a.slice"), 2000, 1900, [10, 40]);
    group(join(root, "a.slice/tjorch.service"), 1024, 600, [100, 50]);
    expect(readMemory(root, "0::/a.slice/tjorch.service")).toEqual({ usedMb: 1850, limitMb: 2000 });
    group(join(root, "a.slice"), "max", 1900, [10, 40]);
    expect(readMemory(root, "0::/a.slice/tjorch.service")).toEqual({ usedMb: 450, limitMb: 1024 });
    // A container sees its own group as the root.
    const own = folder();
    group(own, 1024, 300, [0, 100]);
    expect(readMemory(own, "0::/")).toEqual({ usedMb: 200, limitMb: 1024 });
  });

  it("is that of the server alone where nothing limits it", () => {
    for (const own of ["0::/", null]) {
      const { usedMb, limitMb } = readMemory(folder(), own);
      expect([usedMb > 10, limitMb]).toEqual([true, null]);
    }
  });
});

describe("operators", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function memory(use: MemoryUse, dir = folder()) {
    vi.stubEnv("INVOCATION_ID", undefined);
    vi.stubEnv("TJORCH_MEMORY", undefined);
    const engine = new Engine(openDb(":memory:"));
    const logs: string[] = [];
    const open = () => new Memory(engine, dir, (line) => logs.push(line), () => use);
    const told = () => engine.events({ after: 0, limit: 1000 }).map((e) => e.kind);
    return { dir, logs, open, told, use };
  }

  it("are warned when it was above 80 percent for five minutes, until it is below 70", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-01T12:00:00Z") });
    const { open, told, use } = memory({ usedMb: 850, limitMb: 1000 });
    const m = open();
    /** Looks every ten seconds, as the server does. */
    const pass = (seconds: number, usedMb: number) => {
      use.usedMb = usedMb;
      for (let s = 0; s < seconds; s += 10) {
        vi.setSystemTime(Date.now() + 10_000);
        m.look();
      }
      return m.warnings.map((w) => w.text);
    };
    vi.stubEnv("TJORCH_MEMORY", "1000m");
    expect(pass(290, 850)).toEqual([]);
    expect(pass(10, 700)).toEqual([]); // a build that is over
    expect(pass(300, 850)).toEqual([]);
    expect(pass(10, 860)).toEqual(["The server and what it has started use 860 of 1000 MB of memory. At the limit it is ended and starts again. Raise TJORCH_MEMORY in .env and run `docker compose up -d`."]);
    expect(pass(600, 710)).toHaveLength(1);
    expect(pass(10, 690)).toEqual([]);
    expect(told()).toEqual(["server.memory_high", "server.memory_ok"]);
  });

  it("hear after an end for lack of memory when it was, how much there was, and what to do, for a day", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-01T14:03:00Z") });
    const { dir, logs, open, told, use } = memory({ usedMb: 100, limitMb: 1000 });
    writeFileSync(join(dir, "ended-for-memory"), `2026-03-01T14:02:11Z ${1000 * MB}\n`);
    vi.stubEnv("TJORCH_MEMORY", "1000m");
    const m = open();
    m.begin();
    const said = "The server was ended at 2026-03-01 14:02 UTC because it needed more than its 1000 MB of memory. Raise TJORCH_MEMORY in .env and run `docker compose up -d`.";
    expect(m.warnings).toEqual([{ kind: "ended", text: said, since: expect.any(String) }]);
    expect([logs, told(), existsSync(join(dir, "ended-for-memory"))]).toEqual([[said], ["server.memory_exceeded"], false]);
    // The next start has nothing new to tell, and shows it still.
    const next = open();
    next.begin();
    expect([next.warnings.length, logs.length]).toEqual([1, 1]);
    vi.setSystemTime(Date.now() + 86_500_000);
    next.look();
    expect(next.warnings).toEqual([]);
    // Once more, and somebody has raised the limit already.
    use.limitMb = 2000;
    writeFileSync(join(dir, "ended-for-memory"), `2026-03-03T14:02:11Z ${1000 * MB}\n`);
    next.begin();
    expect(next.warnings[0]!.text).toMatch(/its 1000 MB of memory\. It has 2000 MB now\.$/);
    // With systemd, where the note has no limit if it was not to be read.
    vi.stubEnv("TJORCH_MEMORY", undefined);
    vi.stubEnv("INVOCATION_ID", "x");
    writeFileSync(join(dir, "ended-for-memory"), "2026-03-04T14:02:11Z max\n");
    next.begin();
    expect(next.warnings[0]!.text).toMatch(/its 2000 MB of memory\. Raise MemoryMax in the file of its service and restart it\.$/);
  });

  it("hear the same if it was Node.js whose part was full, with the right time wherever the server is", () => {
    const { dir, open } = memory({ usedMb: 100, limitMb: null });
    const program = `import { reportFullHeap } from ${JSON.stringify(join(import.meta.dirname, "../dist/memory.js"))}; reportFullHeap(process.argv[1]); const all = []; for (;;) all.push(new Array(1000).fill(all.length));`;
    const before = Date.now();
    const { signal } = spawnSync("sh", ["-c", 'ulimit -c 0; exec "$@"', "sh", process.execPath, "--max-old-space-size=40", "--input-type=module", "-e", program, dir], { env: { ...process.env, TZ: "America/New_York" }, stdio: "ignore" });
    expect(signal).toBe("SIGABRT");
    const m = open();
    m.begin();
    const [, at, mb, advice] = /^The server was ended at (.{16}) UTC because it needed more than its (\d+) MB of memory for JavaScript\. (.*)$/.exec(m.warnings[0]!.text)!;
    const minute = Date.parse(`${at!.replace(" ", "T")}:00Z`);
    expect([minute > before - 60_000, minute <= Date.now()]).toEqual([true, true]);
    expect([Number(mb) >= 40, advice]).toEqual([true, "Raise it with NODE_OPTIONS=--max-old-space-size=<MB> in its environment."]);
    // One that was cut off, or is of something else, says nothing and is in nobody's way.
    for (const report of ["{", '{"header":{"trigger":"FatalError"}}']) {
      const other = memory({ usedMb: 100, limitMb: null });
      writeFileSync(join(other.dir, "ended.json"), report);
      const quiet = other.open();
      quiet.begin();
      expect([quiet.warnings, existsSync(join(other.dir, "ended.json"))]).toEqual([[], false]);
    }
  });

  it("are told so by a script that starts the server in a container: it passes on how the server ended and what stops it, and says nothing about any other end", async () => {
    const script = join(import.meta.dirname, "../../../contrib/ended-for-memory");
    const TJORCH_HOME = folder();
    const env = { ...process.env, TJORCH_HOME };
    const ended = (command: string) => spawnSync(script, ["sh", "-c", command], { env }).status;
    // Killed, but not for lack of memory: 128 and the number of the signal.
    expect([ended("exit 0"), ended("exit 3"), ended("kill -9 $$")]).toEqual([0, 3, 137]);
    const run = spawn(script, ["sh", "-c", "trap 'sleep 0.2; exit 5' TERM; echo ready; while :; do sleep 0.05; done"], { env, stdio: ["ignore", "pipe", "ignore"] });
    await once(run.stdout, "data");
    run.kill("SIGTERM");
    expect(await once(run, "exit")).toEqual([5, null]);
    // As systemd calls it.
    expect(spawnSync(script, { env: { ...env, EXIT_STATUS: "KILL" } }).status).toBe(0);
    expect(existsSync(join(TJORCH_HOME, "ended-for-memory"))).toBe(false);
  });
});
