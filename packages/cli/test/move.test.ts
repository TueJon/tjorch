// The server goes to another machine and comes back, with what is typed at each of the two. What is in the file, and what if a move is cut off, is in packages/server/test/move.test.ts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { account } from "./account.js";

/** Asks in its first turn, with work in its worktree that nobody else has. In each further one it goes on with that. */
const AGENT = `#!/bin/sh
cat > /dev/null
cd "$(git -C story worktree list --porcelain | sed -n 's/^worktree //p' | tail -n 1)"
echo "$(pwd) for $TJORCH_URL" >> story
if [ $(wc -l < story) = 1 ]; then tjorch turn ask "How does it end?" --background "The story needs an end." --notes "it has a beginning"; else tjorch turn done "went on"; fi
`;

const SETTINGS = 'port = 0\nperson = "jo"\nholdSeconds = 0\n';
const file = () => join(mkdtempSync(join(tmpdir(), "tjorch-moved-")), "server");

/** Somebody's laptop, on which everything runs as a service, and a task has asked something. */
async function laptop() {
  const one = account();
  const agent = join(one.home, "agent");
  writeFileSync(agent, AGENT, { mode: 0o755 });
  one.configure(`# my own\n${SETTINGS}\n[agents.fake]\ncommand = "${agent}"\n`);
  expect(await one.report("setup", "--service")).toMatchObject({ ok: true, layout: "single", problems: [] });
  const repo = join(one.dir, "dock/story");
  mkdirSync(repo, { recursive: true });
  for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=jo", "-c", "user.email=jo@example.com", "commit", "-q", "--allow-empty", "-m", "begin"]]) execFileSync("git", args, { cwd: repo });
  expect(await one.tjorch("task", "new", "Write a story", "--writes", repo, "--worktree")).toMatchObject({ code: 0 });
  await asks(one);
  return one;
}

type Machine = ReturnType<typeof account>;
const asks = (one: Machine) => vi.waitFor(async () => expect((await one.tjorch("decision", "list")).text).toContain("How does it end?"), 20_000);
const turns = async (one: Machine) => (await one.tjorch("task", "show", "1")).text;
/** The one story there is on a machine: a line for each turn, with the directory and the server. */
function story(one: Machine): string[][] {
  const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: join(one.dir, "dock/story"), encoding: "utf8" }).match(/(?<=^worktree ).*/gm)!;
  expect(worktrees).toHaveLength(2);
  return readFileSync(join(worktrees[1]!, "story"), "utf8").trim().split("\n").map((line) => line.split(" for "));
}

describe("tjorch server export and import", () => {
  it("take the server to another machine and back, and the agents go on where they were each time", async () => {
    const [one, host, there, back] = [await laptop(), account(), file(), file()];
    const before = one.config();

    const exported = await one.report("server", "export", there);
    expect(exported).toMatchObject({ code: 0, ok: true, layout: "runner", problems: [] });
    expect(exported.done).toEqual([expect.stringContaining("removed the service"), `wrote ${there}, which is the whole server`, expect.stringContaining(join(one.dir, "moved"))]);
    expect(exported.next.map(({ on, run }) => [on, run])).toEqual([["the machine it goes to", "tjorch server import server"], ["this machine", "tjorch runner pair <address> <code> --service"]]);
    expect(one.config()).not.toMatch(/port|person/);
    for (const args of [["serve"], ["check"], ["setup"]]) expect(await one.tjorch(...args)).toEqual({ code: 1, text: expect.stringMatching(/has moved to another machine.*tjorch runner pair.*tjorch server export --undo/s) });

    expect(await host.report("server", "import", there)).toMatchObject({ code: 0, ok: true, layout: "server", problems: [], next: [{ run: "tjorch setup --service" }] });
    const invited = (await host.report("setup", "--service")).next.find(({ on }) => on === "the machine with the agents");
    expect(await one.report(...invited!.run.split(" ").slice(1), "--service", "--yes")).toMatchObject({ code: 0, ok: true, layout: "runner", problems: [] });
    await vi.waitFor(async () => expect((await host.tjorch("runner", "list")).text).toBe(`${hostname()}: connected\n`), 20_000);
    expect(await host.tjorch("decision", "answer", "1@1=well")).toMatchObject({ code: 0 });
    await vi.waitFor(async () => expect(await turns(host)).toContain("went on"), 20_000);
    const [first, second, ...others] = story(one);
    expect(others).toEqual([]);
    expect(second![0]).toBe(first![0]);
    expect(second![1]).toBe(host.url());
    expect(existsSync(join(host.dir, "dock"))).toBe(false);

    expect(await host.report("server", "export", back)).toMatchObject({ code: 0, ok: true, layout: null, next: [{ run: "tjorch server import server" }] });
    const imported = await one.report("server", "import", back);
    expect(imported).toMatchObject({ code: 0, ok: true, layout: "single", problems: [], next: [{ run: "tjorch setup --service" }] });
    expect(imported.done).toEqual([expect.stringContaining("removed the service"), `the server is in ${one.dir} now`, `the runner of this machine, "${hostname()}", is part of it, with its worktrees and sessions`, expect.stringContaining("before-import-")]);
    expect(await one.report("setup", "--service")).toMatchObject({ code: 0, ok: true, layout: "single", problems: [] });
    expect(await one.tjorch("task", "reopen", "1", "And then?")).toMatchObject({ code: 0 });
    await vi.waitFor(() => expect(story(one)).toHaveLength(3), 20_000);
    expect(story(one)[2]).toEqual([first![0], one.url()]);
    expect((await one.tjorch("runner", "list")).text).toBe(`${hostname()}: connected; part of the server\n`);
    expect(one.config()).toContain("# my own\n");
    expect(before).toContain("# my own\n");
  }, 90_000);

  it("are taken back with --undo, as long as the machine works for no other server", async () => {
    const [one, to] = [await laptop(), file()];
    const before = one.config();
    await one.report("server", "export", to);
    writeFileSync(join(one.dir, "config.toml"), `${one.config()}\n# changed\n`);
    const undone = await one.report("server", "export", "--undo");
    expect(undone).toMatchObject({ code: 0, ok: true, layout: "single", next: [{ run: "tjorch setup --service" }] });
    expect(undone.notes).toContainEqual(expect.stringContaining("config.toml.machine"));
    expect(one.config()).toBe(before);
    expect(await one.report("setup", "--service")).toMatchObject({ code: 0, ok: true });
    await asks(one);
    expect(await one.report("server", "export", "--undo")).toMatchObject({ code: 1, ok: false, problems: [{ text: expect.stringContaining("no server has been moved away from") }] });
  }, 60_000);

  it("say what is wrong before anything has ended", async () => {
    const one = await laptop();
    const files = readdirSync(one.dir);
    const refused = async (text: string, ...args: string[]) => {
      const { code, done, problems, next } = await one.report("server", ...args);
      expect([code, done, next]).toEqual([1, [], []]);
      expect(problems).toEqual([{ about: "this machine", text: expect.stringContaining(text) }]);
    };
    await refused("there is no directory", "export", "/nowhere/server");
    await refused("exists already", "export", join(one.dir, "config.toml"));
    await refused("there is a server in", "import", join(one.dir, "tjorch.db"));
    expect(await one.tjorch("server", "export", "here", "--undo")).toEqual({ code: 1, text: expect.stringContaining("takes nothing else") });
    expect(readdirSync(one.dir)).toEqual(files);
    expect((await one.tjorch("runner", "list")).text).toContain("connected");
  }, 40_000);
});
