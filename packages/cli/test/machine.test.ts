// A machine with the agents and a server on another one, as somebody sets them up: two data directories, two processes, and what is typed at each.
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TjorchClient } from "@tjorch/client";

const bin = join(import.meta.dirname, "../bin/tjorch");
const running: ChildProcess[] = [];
const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
async function stop(child: ChildProcess) {
  if (ended(child)) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
}
afterEach(async () => void (await Promise.all(running.splice(0).map(stop))));

const AGENT = `#!/bin/sh
brief=$(cat)
case "$brief" in
  *"gone to another machine"*) echo "$brief" > ../brief; tjorch turn done "dug over there" ;;
  *"DIG"*) echo hole > hole; tjorch turn ask "How deep?" --background "There is a hole." --recommend "deep: it holds" --option "flat: it is quick" --notes "the place is marked" ;;
  *"WHERE"*) echo "$(pwd) for $TJORCH_URL" > said; tjorch turn done "worked on over there" ;;
  *"PAIR"*) for what in "runner pair http://127.0.0.1:1 AAAA-BBBB" runner "runner stop" "login http://127.0.0.1:1" logout; do tjorch $what; done > said 2>&1; tjorch turn done "tried" ;;
  *"READ"*) id=$(echo "$brief" | sed -n 's/^- .*tjorch turn fetch //p'); file=$("$TJORCH_COMMAND" turn fetch "$id") && { echo "$file"; cat "$file"; } > said; tjorch turn done "read" ;;
  *"WAIT"*) echo $$ >> said; while [ ! -e go ]; do sleep 0.1; done; rm go; tjorch turn done "waited" ;;
esac
`;

/** One machine: its data directory, and what is typed there. */
function machine(config?: string) {
  const home = mkdtempSync(join(tmpdir(), "tjorch-machine-"));
  if (config !== undefined) writeFileSync(join(home, "config.toml"), config);
  const env = { ...process.env, TJORCH_HOME: home, TJORCH_URL: "", TJORCH_TASK: "", TJORCH_TURN: "", TJORCH_TOKEN: "", AGENTDOCK_REGISTRY: join(home, "docks.json"), NO_COLOR: "1" };
  const tjorch = (...args: string[]) => new Promise<{ code: number; text: string }>((resolve) => void execFile(bin, args, { env, cwd: home }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr })).stdin!.end());
  /** Starts something that goes on until it is stopped, and waits until it has said `text`. */
  const start = async (text: string, ...args: string[]) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    running.push(child);
    let log = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (log += chunk));
    await vi.waitFor(() => {
      if (!log.includes(text) && !ended(child)) throw new Error(`"${text}" has not been said: ${log}`);
    }, 20_000);
    if (ended(child)) throw new Error(log);
    return { log: () => log, child, stop: () => stop(child) };
  };
  /** What an agent has left in the first dock of this machine. */
  const said = () => readFileSync(join(home, "dock/said"), "utf8");
  return { home, tjorch, start, said };
}

function withAgent(settings = "") {
  const file = join(mkdtempSync(join(tmpdir(), "tjorch-machine-agent-")), "agent");
  writeFileSync(file, AGENT);
  chmodSync(file, 0o755);
  return machine(`${settings}[agents.fake]\ncommand = "${file}"\n`);
}

const SERVER = 'port = 0\nperson = "jo"\nholdSeconds = 0\n';

/** A server, on which no agents work unless it is said. */
async function host(server = machine(`runner = false\n${SERVER}`)) {
  const { log } = await server.start("web UI", "serve");
  const url = readFileSync(join(server.home, "url"), "utf8").trim();
  /** The command an invitation prints, without `tjorch`. */
  const invite = async (...args: string[]) => (await server.tjorch("runner", "invite", ...args)).text.split("\n")[0]!.split(" ").slice(1);
  return { ...server, url, invite, log };
}

describe("a server and the machine with the agents apart", () => {
  it("are set up with the command that the server prints, and then a task is worked on over there", async () => {
    const server = await host();
    const laptop = withAgent();
    expect(server.log()).toContain("agents: on other machines (`tjorch runner list`)");
    expect(await server.tjorch("runner", "list")).toEqual({ code: 0, text: "there is no machine with agents yet; `tjorch runner invite` lets one in\n" });
    expect(await server.tjorch("task", "new", "WHERE")).toEqual({ code: 1, text: expect.stringContaining("there is no machine with agents yet") });
    expect(await laptop.tjorch("runner")).toEqual({ code: 1, text: expect.stringContaining("no server has let this machine in yet") });

    const pair = await server.invite("--name", "laptop");
    expect(pair).toEqual(["runner", "pair", server.url, expect.stringMatching(/^([A-Z2-9]{4}-){4}[A-Z2-9]{4}$/)]);
    expect(await laptop.tjorch(...pair, "--yes")).toEqual({ code: 0, text: `paired with ${server.url} as "laptop"\nnext, on this machine: tjorch runner\n  it runs until you end it; with --service it would start with this machine\n` });
    expect((await server.tjorch("runner", "list")).text).toBe("laptop: has not connected so far\n");

    const runner = await laptop.start("connected to", "runner");
    expect(runner.log()).toContain(`this machine works for ${server.url}\n  data: ${laptop.home}\n  agents: fake\n`);
    expect((await server.tjorch("runner", "list")).text).toBe("laptop: connected\n");
    expect(await server.tjorch("task", "new", "WHERE", "--writes", ".")).toEqual({ code: 1, text: expect.stringContaining("the agents work on another machine; name the directory over there with its whole path") });
    expect(await server.tjorch("task", "new", "WHERE")).toMatchObject({ code: 0 });
    await vi.waitFor(async () => expect((await server.tjorch("task", "show", "1")).text).toContain("worked on over there"), 20_000);
    expect(laptop.said()).toBe(`${join(laptop.home, "dock")} for ${server.url}\n`);
    expect(existsSync(join(server.home, "dock"))).toBe(false);

    // A file somebody gives a task is on the server; the agent gets it over the connection, and not into a checkout.
    await server.tjorch("pause", "until the file is there");
    await server.tjorch("task", "new", "READ");
    writeFileSync(join(server.home, "plan.txt"), "the plan\n");
    expect(await server.tjorch("task", "attach", "2", join(server.home, "plan.txt"))).toMatchObject({ code: 0 });
    await server.tjorch("unpause");
    await vi.waitFor(async () => expect((await server.tjorch("task", "show", "2")).text).toMatch(/^state: +done/m), 20_000);
    expect(laptop.said()).toMatch(/^\/.*\/tjorch-file-\w+\/plan\.txt\nthe plan\n$/);

    // What belongs to the server is asked there, and what belongs to this machine here.
    expect(await laptop.tjorch("task", "list")).toEqual({ code: 1, text: expect.stringContaining(`this machine works for ${server.url}; to give commands from here as well, log in: tjorch login ${server.url}`) });
    expect(await laptop.tjorch("check")).toEqual({ code: 0, text: "nothing is wrong\n" });
    const settings = readFileSync(join(laptop.home, "config.toml"), "utf8");
    writeFileSync(join(laptop.home, "config.toml"), `minFreeGb = 1000000000\n${settings}`);
    expect(await laptop.tjorch("check")).toEqual({ code: 1, text: expect.stringMatching(/only \S+ GB are free where .* is; no turn starts with less than 1000000000 GB \(minFreeGb in config\.toml\)/) });
    writeFileSync(join(laptop.home, "config.toml"), settings);
    expect(await laptop.tjorch("serve")).toEqual({ code: 1, text: expect.stringContaining("the agents of this machine work for http") });
    expect(await server.tjorch("runner")).toEqual({ code: 1, text: expect.stringContaining("is the data directory of a server") });
    expect(await laptop.tjorch(...(await server.invite()), "--yes")).toEqual({ code: 1, text: expect.stringMatching(/runs|running/) });

    await runner.stop();
    expect(runner.log()).toContain("stopping running turns…");
    expect(runner.log()).not.toContain("no connection");
    expect((await server.tjorch("runner", "list")).text).toMatch(/^laptop: not connected; heard of last at /);
    await (await laptop.start("connected to", "runner")).stop();
  }, 60_000);

  it("are never brought together by an agent", async () => {
    const server = await host();
    const laptop = withAgent();
    await laptop.tjorch(...(await server.invite()), "--yes");
    await laptop.start("connected to", "runner");
    await server.tjorch("task", "new", "PAIR");
    await vi.waitFor(async () => expect((await server.tjorch("task", "show", "1")).text).toContain("tried"), 20_000);
    expect(laptop.said()).toBe(["runner pair", "runner", "runner stop", "login", "logout"].map((command) => `tjorch: "tjorch ${command}" is for a person, not for use inside a turn\n`).join(""));
  }, 60_000);
});

describe("a server with agents of its own and a laptop", () => {
  it("name the machine as soon as there are two, and say what waits for the one that is away", async () => {
    const server = await host(withAgent(SERVER));
    const laptop = withAgent();
    const text = async (...args: string[]) => (await server.tjorch(...args)).text;
    const said = (what: string | RegExp, ...args: string[]) => vi.waitFor(async () => expect(await text(...args)).toMatch(what), 20_000);
    await text("task", "new", "WHERE");
    await said("worked on over there", "task", "show", "1");
    for (const command of [["status"], ["task", "list"], ["task", "show", "1"], ["space", "list"], ["docks"], ["agents"]]) expect(await text(...command)).not.toMatch(/machine:| on here/);

    await laptop.tjorch(...(await server.invite("--name", "laptop")), "--yes");
    const runner = await laptop.start("connected to", "runner");
    await said(/^laptop: connected$/m, "runner", "list");
    expect(await text("runner", "default", "laptop")).toBe("new spaces begin on laptop; those that exist stay where they are\n");
    expect(await text("runner", "list")).toBe("here: connected; part of the server\nlaptop: connected; new spaces begin here\n");
    expect(await text("space", "new", "field", "--entry", "tjorch")).toBe("space field created; its tasks start in tjorch\n");
    expect(await text("space", "new", "yard", "--entry", "tjorch", "--runner", "here")).toBe("space yard created; its tasks start in tjorch\n");
    expect(await text("space", "list")).toMatch(/^jo .* on here\nfield .* on laptop\nyard .* on here\n$/);
    expect(await text("space", "show", "field")).toContain("machine:   laptop\n");
    expect(await text("status")).toMatch(/machine: {3}here\nmachine: {3}laptop\n/);
    expect(await text("task", "new", "WAIT", "--space", "field")).toContain('the space "field" works on the machine "laptop", and the directories are on "here"');
    expect(await text("task", "new", "WAIT", "--space", "field", "--runner", "laptop")).toBe("task 2 created: WAIT\n");
    await vi.waitFor(() => expect(laptop.said()).toMatch(/^\d+\n$/), 20_000);
    expect(await text("task", "list", "--state", "running")).toMatch(/^ *2 .*on laptop/);
    expect(await text("task", "show", "2")).toContain("machine:   laptop\n");

    runner.child.kill("SIGKILL");
    await said(/laptop: not connected; heard of last at /, "runner", "list");
    expect(await text("status")).toMatch(/machine: {3}laptop, not connected since \S+\n/);
    expect(await text("task", "message", "2", "and mind the step")).toMatch(/\nThe machine laptop has not been connected since \S+Z\. The agent there hears of it when it is back\.\n$/);
    expect(await text("task", "new", "WHERE", "--space", "field", "--runner", "laptop")).toMatch(/^task 3 created: WHERE\nThe machine laptop has not been connected since \S+Z\. The task goes on when it is back\.\n$/);
    expect(await text("task", "new", "WHERE", "--space", "yard")).toBe("task 4 created: WHERE\n");
    expect(await text("task", "log", "2")).toMatch(/^tjorch: the machine "laptop" has not been connected since /);
    expect(await text("agents", "--runner", "laptop")).toMatch(/^tjorch: the machine "laptop" has not been connected since /);
    await said("worked on over there", "task", "show", "4");

    await laptop.start("connected to", "runner");
    await said("waits for: a person: the turn was interrupted", "task", "show", "2");
    expect(await text("task", "message", "2", "go on")).not.toContain("The machine");
    await vi.waitFor(() => expect(laptop.said()).toMatch(/^\d+\n\d+\n$/), 20_000);
    writeFileSync(join(laptop.home, "dock/go"), "");
    await said("waited", "task", "show", "2");
    await said("worked on over there", "task", "show", "3");

    await text("runner", "revoke", "laptop");
    expect(await text("status")).toMatch(/machine: {3}laptop, revoked\n/);
    expect(await text("task", "reopen", "2", "and again")).toContain("\nThe machine laptop was revoked and does not come back. The task goes on when the space is on another one: tjorch space update field --runner <runner>\n");
  }, 90_000);
});

describe("tjorch space update --runner", () => {
  /** Makes a repository of what is in the first dock of a machine. */
  const committed = ({ home }: { home: string }) => {
    const git = (...args: string[]) => execFileSync("git", ["-C", join(home, "dock"), "-c", "user.name=x", "-c", "user.email=x@example.com", ...args]);
    git("init", "-q", "-b", "main"), git("add", "-A"), git("commit", "-q", "--allow-empty", "-m", "all of it");
  };

  it("says what a move means, moves nothing without a yes, and lets every task go on over there with its notes", async () => {
    const server = await host(withAgent(SERVER));
    const laptop = withAgent();
    await laptop.tjorch(...(await server.invite("--name", "laptop")), "--yes");
    const runner = await laptop.start("connected to", "runner");
    const move = (to: string, ...args: string[]) => server.tjorch("space", "update", "jo", "--runner", to, ...args);
    const said = (what: string | RegExp, ...args: string[]) => vi.waitFor(async () => expect((await server.tjorch(...args)).text).toMatch(what), 20_000);

    await server.tjorch("task", "new", "WAIT");
    await vi.waitFor(() => server.said(), 20_000);
    expect(await move("laptop", "--yes")).toEqual({ code: 1, text: expect.stringMatching(/^tjorch: the space "jo" cannot go to laptop now, and nothing has been changed: task 1 is running; wait for the end of the turn or stop it\n/) });
    writeFileSync(join(server.home, "dock/go"), "");
    await said("waited", "task", "show", "1");

    committed(server), committed(laptop);
    const [here, there] = [server, laptop].map(({ home }) => realpathSync(join(home, "dock"))) as [string, string];
    await server.tjorch("task", "new", "DIG", "--writes", here);
    await said("How deep", "decision", "list");
    const meaning = [
      "Tasks, notes, questions and automations go along to laptop; the contexts of the agents do not: each goes on from its notes.",
      `works in:     ${here} on here, then ${there} on laptop`,
      `stays behind: task 2 "DIG": ${here}, on branch main: 1 changed file not committed, 1 commit not pushed`,
    ];
    const unsure = await move("laptop");
    expect(unsure.code).toBe(1);
    for (const line of [...meaning, "nothing has been changed; --yes says that this is meant"]) expect(unsure.text).toContain(line);
    expect((await server.tjorch("space", "show", "jo")).text).toContain("(revision 1)");
    expect(await move("laptop", "--yes")).toEqual({ code: 0, text: [...meaning, "space jo is on laptop now; its tasks start in tjorch", ""].join("\n") });
    expect(await move("laptop")).toEqual({ code: 0, text: "space jo updated\n" });

    await server.tjorch("decision", "answer", "1@1=deep");
    await said("dug over there", "task", "show", "2");
    expect(readFileSync(join(laptop.home, "brief"), "utf8")).toContain(`This task has gone to another machine: you worked on "here" before, and your files, processes and context of there are not here. What was pushed can be fetched; the rest has to be done again, unless somebody brings it. What you left there:\n- ${meaning[2]!.split('"DIG": ')[1]}\n`);
    expect(readFileSync(join(laptop.home, "brief"), "utf8")).toContain("the place is marked");

    // The machine it is on now does not come back: what lies there cannot be known, which keeps nobody from leaving it.
    await server.tjorch("task", "new", "DIG", "--runner", "laptop", "--writes", there);
    await said("How deep", "decision", "list");
    runner.child.kill("SIGKILL");
    await said(/laptop: not connected/, "runner", "list");
    const back = await move("here", "--yes");
    expect(back).toEqual({ code: 0, text: expect.stringMatching(/\nstays behind: whatever has not been pushed\. Nobody can say what that is: the machine "laptop" has not been connected since .*\nspace jo is on here now; its tasks start in tjorch\n$/) });
    await server.tjorch("decision", "answer", "2@1=deep");
    await said("dug over there", "task", "show", "3");
    expect(readFileSync(join(server.home, "brief"), "utf8")).toContain(`- ${there}: nobody could look what of it is nowhere else\n`);
  }, 90_000);
});

describe("tjorch login", () => {
  /** Logs the command line of a machine in, as the operator confirms it. */
  async function logIn(server: Awaited<ReturnType<typeof host>>, laptop: ReturnType<typeof machine>, ...args: string[]) {
    const line = await laptop.start("Waiting", "login", server.url, ...args);
    const [, page, code] = /^Open (\S+) in a browser where you are logged in, and type this code there: (\S+)\n/.exec(line.log())!;
    expect(page).toBe(`${server.url}/#/logins`);
    const operator = new TjorchClient({ url: server.url, token: readFileSync(join(server.home, "operator-token"), "utf8").trim() });
    const { device } = await operator.confirmLogin(code!);
    await vi.waitFor(() => expect(line.child.exitCode).toBe(0), 20_000);
    return { device, operator, said: line.log().split("Waiting …\n")[1]! };
  }

  it("lets a person give commands from the machine with the agents, until it is ended", async () => {
    const server = await host();
    const laptop = withAgent();
    await laptop.tjorch(...(await server.invite("--name", "laptop")), "--yes");
    await laptop.start("connected to", "runner");
    expect(await laptop.tjorch("logout")).toEqual({ code: 1, text: "tjorch: this command line is not logged in anywhere\n" });
    expect(await laptop.tjorch("login", "http://tjorch.example.com")).toEqual({ code: 1, text: expect.stringContaining("would not be encrypted") });
    expect(await server.tjorch("login", server.url)).toEqual({ code: 1, text: expect.stringContaining("belongs to a server, and commands are for that one") });

    const { device, operator, said } = await logIn(server, laptop, "--name", "my laptop");
    expect(device).toBe("my laptop");
    expect(said).toMatch(/^logged in at http:\S+ as jo, until \d{4}-\d\d-\d\d at the latest; `tjorch logout` ends it\.\nWhatever runs as your user on this machine can use this login too, an agent as well\.\n$/);
    expect(statSync(join(laptop.home, "login.json")).mode & 0o777).toBe(0o600);
    expect(await laptop.tjorch("login", server.url)).toEqual({ code: 0, text: `logged in at ${server.url} as jo already\n` });
    expect(await laptop.tjorch("login", "https://tjorch.example.com")).toEqual({ code: 1, text: expect.stringContaining(`this command line is logged in at ${server.url}; \`tjorch logout\` ends that`) });

    // It works in the directory where it is typed, which the server has not got.
    expect(await laptop.tjorch("task", "new", "WHERE")).toEqual({ code: 0, text: "task 1 created: WHERE\n" });
    await vi.waitFor(async () => expect((await laptop.tjorch("task", "show", "1")).text).toContain("worked on over there"), 20_000);
    expect((await operator.task(1)).task.writes).toMatchObject([{ directory: realpathSync(laptop.home) }]);
    // The link to the web UI carries nothing that lets somebody in, and what belongs to the server is left alone from here.
    expect(await laptop.tjorch("open")).toEqual({ code: 0, text: `${server.url}/\n` });
    expect(await laptop.tjorch("stop")).toEqual({ code: 1, text: expect.stringContaining("is stopped on the machine it runs on; `tjorch runner stop` ends what runs on this one") });

    expect(await laptop.tjorch("logout")).toEqual({ code: 0, text: `logged out at ${server.url}\n` });
    expect(existsSync(join(laptop.home, "login.json"))).toBe(false);
    expect((await operator.logins()).logins).toEqual([]);
    expect(await laptop.tjorch("task", "list")).toEqual({ code: 1, text: expect.stringContaining("log in: tjorch login") });
  }, 60_000);

  it("knows which machine a directory is on: a space that works on another one does not write at the same path there", async () => {
    const server = await host(withAgent(SERVER));
    const laptop = withAgent();
    await laptop.tjorch(...(await server.invite("--name", "laptop")), "--yes");
    await laptop.start("connected to", "runner");
    const { operator } = await logIn(server, laptop);
    const elsewhere = { code: 1, text: expect.stringContaining('the space "jo" works on the machine "here", and the directories are on "laptop"; name some of "here", or a space that works where these are') };
    expect(await laptop.tjorch("task", "new", "WHERE")).toEqual(elsewhere);
    expect(await laptop.tjorch("automation", "new", "WHERE", "--schedule", "0 0 1 1 *")).toEqual(elsewhere);
    expect(await laptop.tjorch("task", "new", "WHERE", "--runner", "here", "--writes", ".")).toEqual({ code: 1, text: expect.stringContaining("name the directory over there with its whole path") });
    expect(await laptop.tjorch("task", "new", "WHERE", "--read-only")).toMatchObject({ code: 0 });
    expect(await laptop.tjorch("task", "new", "WHERE", "--runner", "here", "--writes", server.home)).toMatchObject({ code: 0 });
    expect((await operator.task(2)).task.writes).toMatchObject([{ directory: realpathSync(server.home) }]);
    expect(await laptop.tjorch("space", "new", "field", "--entry", "tjorch", "--runner", "laptop")).toMatchObject({ code: 0 });
    expect(await laptop.tjorch("task", "new", "WHERE", "--space", "field")).toMatchObject({ code: 0 });
    expect(await server.tjorch("task", "new", "WHERE", "--space", "field")).toEqual({ code: 1, text: expect.stringContaining('works on the machine "laptop", and the directories are on "here"') });

    // Ended somewhere else.
    await operator.endLogin((await operator.logins()).logins[0]!.id);
    expect(await laptop.tjorch("task", "list")).toEqual({ code: 1, text: expect.stringContaining(`The login of this command line has ended; for a new one: tjorch login ${server.url}\n`) });
    expect(await laptop.tjorch("logout")).toEqual({ code: 0, text: `logged out at ${server.url}\n` });
  }, 60_000);
});

describe("tjorch runner status, stop and lost", () => {
  it("show a machine from its own side, stop it when it has nothing to do, and give up what ran on one that is gone", async () => {
    const server = await host();
    const laptop = withAgent();
    const status = async () => (await laptop.tjorch("runner", "status")).text;
    expect(await status()).toContain("no server has let this machine in yet");
    expect(await laptop.tjorch("runner", "stop")).toEqual({ code: 1, text: "tjorch: the runner of this machine does not run\n" });
    await laptop.tjorch(...(await server.invite("--name", "laptop")), "--yes");
    expect(await status()).toBe(`this machine works for ${server.url}\nnot running; \`tjorch runner\` starts it\n`);

    const first = await laptop.start("connected to", "runner");
    await vi.waitFor(async () => expect(await status()).toMatch(/^this machine works for .*\nconnected since \S+\nnothing runs\n$/), 20_000);
    await server.tjorch("task", "new", "WAIT");
    await vi.waitFor(async () => expect(await status()).toMatch(/\nruns: a turn of task 1\n/), 20_000);
    const stopping = await laptop.start("takes nothing more", "runner", "stop", "--when-idle", "5");
    expect(await status()).toContain("stops when nothing runs any more, at ");
    await server.tjorch("task", "new", "WAIT for the next start");
    await vi.waitFor(() => expect(laptop.said()).toMatch(/^\d+\n$/), 20_000);
    expect(stopping.child.exitCode).toBeNull();
    writeFileSync(join(laptop.home, "dock/go"), "");
    await vi.waitFor(() => expect([stopping.child.exitCode, first.child.exitCode]).toEqual([0, 0]), 20_000);
    expect(stopping.log()).toBe("this machine takes nothing more; the runner stops when the 1 running have ended, in 5 minutes at the latest\nstopped\n");
    expect((await server.tjorch("task", "show", "1")).text).toContain("waited");
    expect(laptop.said()).toMatch(/^\d+\n$/);
    expect(await status()).toMatch(/\nnot running; it was started last at \S+\n$/);

    // This time it is gone without a word, and its agent works on.
    const { child } = await laptop.start("connected to", "runner");
    await vi.waitFor(() => expect(laptop.said()).toMatch(/^\d+\n\d+\n$/), 20_000);
    const agent = Number(laptop.said().split("\n")[1]);
    expect(await server.tjorch("runner", "lost", "laptop", "--yes")).toEqual({ code: 1, text: expect.stringContaining("this runner is connected") });
    child.kill("SIGKILL");
    await vi.waitFor(async () => expect((await server.tjorch("runner", "list")).text).toContain("laptop: not connected"), 20_000);
    expect(await status()).toContain("was cut off, which the next start tells the server: a turn of task 2\n");
    expect(await server.tjorch("runner", "lost", "laptop")).toEqual({ code: 1, text: expect.stringContaining("Its agents may still be running, and may still push.") });
    expect(await server.tjorch("runner", "lost", "laptop", "--yes")).toEqual({ code: 0, text: "given up: task 2\n" });
    expect(await server.tjorch("runner", "lost", "laptop", "--yes")).toEqual({ code: 0, text: "nothing was running on laptop\n" });
    expect(process.kill(agent, 0)).toBe(true);
    const last = await laptop.start("connected to", "runner");
    await vi.waitFor(() => expect(() => process.kill(agent, 0)).toThrow(), 20_000);
    expect(await laptop.tjorch("runner", "stop")).toEqual({ code: 0, text: "the runner stops\nstopped\n" });
    await vi.waitFor(() => expect(last.child.exitCode).toBe(0), 20_000);
  }, 90_000);
});

describe("tjorch runner pair", () => {
  it("asks nobody without a terminal, but says which decision is missing, and has changed nothing then", async () => {
    const server = await host();
    const laptop = withAgent();
    const pair = await server.invite();
    const { code, text } = await laptop.tjorch(...pair);
    expect(code).toBe(2);
    expect(text).toMatch(/^http:\S+ is run by jo\. It could start fake \(as \S+\) here, in a dock that is made for it and in every directory their user may use, and have done with them what their user may do on this machine\. Let this server start agents here\?\n--yes says yes; without a terminal nobody is asked\n$/);
    const told = await laptop.tjorch(...pair, "--json");
    expect(told.code).toBe(2);
    expect(JSON.parse(told.text)).toEqual({ ok: false, layout: "runner", done: [], missing: [{ flag: "--yes", values: [], question: expect.stringContaining("is run by jo") }], problems: [], notes: [], next: [] });
    expect(existsSync(join(laptop.home, "runner.db"))).toBe(false);
    expect((await server.tjorch("runner", "list")).text).toContain("there is no machine with agents yet");
  }, 30_000);

  it("can be repeated, and says only what it has changed", async () => {
    const server = await host();
    const laptop = machine();
    const pair = [...(await server.invite()), "--yes", "--json"];
    const file = join(laptop.home, "config.toml");
    const first = await laptop.tjorch(...pair);
    const next = [{ on: "this machine", run: "tjorch runner", why: expect.stringContaining("--service") }];
    expect(JSON.parse(first.text)).toEqual({ ok: true, layout: "runner", done: [expect.stringMatching(/^paired with http/), `wrote ${file}, which says what may run here`], missing: [], problems: expect.any(Array), notes: [], next });
    expect(first.code).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("[agents.");
    const again = await laptop.tjorch(...pair);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.text)).toEqual({ ok: true, layout: "runner", done: [], missing: [], problems: [], notes: [], next });
  }, 30_000);

  it("says what is in the way", async () => {
    const server = await host();
    const laptop = withAgent();
    const pair = await server.invite();
    const said = async (...args: string[]) => {
      const { code, text } = await laptop.tjorch("runner", "pair", ...args, "--yes");
      expect(code).toBe(1);
      return text;
    };
    expect(await said(server.url, "AAAA-BBBB")).toMatch(/^the server: this code is wrong, has been used, or is older than ten minutes/);
    expect(await said("http://tjorch.example.com", "AAAA-BBBB")).toMatch(/^this machine: the connection to tjorch\.example\.com would not be encrypted/);
    expect(await said("http://127.0.0.1:1", "AAAA-BBBB")).toMatch(/^the server: /);
    expect(await said(server.url)).toContain("needs the address of the server and a code");
    expect((await server.tjorch(...pair, "--yes")).text).toMatch(/^this machine: \S+ is the data directory of a server/);
    writeFileSync(join(laptop.home, "config.toml"), "port = 1\n");
    expect(await said(server.url, pair[3]!)).toMatch(/^this machine: config\.toml: the server of this machine is somewhere else/);
    expect(existsSync(join(laptop.home, "runner.db"))).toBe(false);
    writeFileSync(join(laptop.home, "config.toml"), 'dock = "gone"\n[agents.fake]\ncommand = "sh"\n');
    expect(await said(server.url, pair[3]!)).toMatch(/^the first dock: there is no dock "gone" on this machine/);
  }, 30_000);
});
