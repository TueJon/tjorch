// Agents of another OS user. With one account there is no second user to log in as, but the kernel knows
// one: in a user namespace a process gets one of the account's subordinate user ids. To the files of
// the server it is a stranger, exactly as a user of its own would be. Only `sudo` itself is played.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WS from "ws";
import { TjorchClient, type TerminalServerMessage } from "@tjorch/client";
import { person } from "@tjorch/core";
import { directoryDocks, spaceAt } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";

const AS_AGENT = ["setpriv", "--reuid", "2000", "--regid", "2000", "--clear-groups"];
const NAMESPACE = ["-U", "--map-auto", "--map-root-user"];
const possible = spawnSync("unshare", [...NAMESPACE, ...AS_AGENT, "true"], { timeout: 5000, killSignal: "SIGKILL" }).status === 0; // in a container it may wait for ever

/** Like sudo: only for users it knows, another user id, and nothing of the environment but what is named. */
const sudo = (namespace: number) => `#!/bin/bash
[ "$1 $2 $3" = "-n -H -u" ] && [[ "$5" == --preserve-env=* ]] && [ "$6" = "--" ] || { echo "sudo: usage" >&2; exit 1; }
user=$4; names=\${5#--preserve-env=}; shift 6; umask 022
if [ "$user" = "${userInfo().username}" ]; then exec "$@"; fi
[ "$user" = agent ] || { echo "sudo: unknown user $user" >&2; exit 1; }
kept=(); IFS=,; for name in $names; do kept+=("$name=\${!name}"); done; unset IFS
exec nsenter -t ${namespace} -U ${AS_AGENT.join(" ")} env -i HOME=/tmp USER=agent LOGNAME=agent PATH=/usr/sbin:/usr/bin "\${kept[@]}" "$@"
`;

/** An agent that tries what it should not be able to do, and says how that went. */
const AGENT = `#!${process.execPath}
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const { TJORCH_RUNNER, TJORCH_TURN, TJORCH_TOKEN, HOME, USER, SECRETS, SSH_AUTH_SOCK } = process.env;
if (process.argv.includes("--resume")) { /* one text, or a terminal shows the number in colour */ console.log("at the terminal as " + process.getuid()); setInterval(() => {}, 1000); }
else {
  const brief = readFileSync(0, "utf8");
  console.log(JSON.stringify({ type: "system", session_id: "s" }));
  const post = async (path, body) => (await fetch(TJORCH_RUNNER + "/api/v1/turn/" + path, { method: "POST", headers: { "idempotency-key": path + TJORCH_TURN, authorization: "Turn " + TJORCH_TURN + "." + TJORCH_TOKEN }, body: JSON.stringify(body) })).json();
  const read = SECRETS.split(":").map((file) => { try { return readFileSync(file, "utf8").length; } catch (err) { return err.code; } });
  spawn("setsid", ["sleep", "300"], { stdio: "ignore" }).unref();
  const result = { uid: process.getuid(), HOME, USER, sock: SSH_AUTH_SOCK ?? null, read, cwd: process.cwd(), args: process.argv.length };
  const [, id] = /tjorch turn fetch (\\d+)/.exec(brief) ?? [];
  if (id) result.file = await (await fetch(TJORCH_RUNNER + "/api/v1/turn/attachments/" + id, { headers: { authorization: "Turn " + TJORCH_TURN + "." + TJORCH_TOKEN } })).text();
  result.child = (await post("tasks", { task: { goal: "read it for me", agent: "own" } })).error;
  try { writeFileSync("made.txt", "by the agent"); result.wrote = true; } catch (err) { result.wrote = err.code; }
  await post("end", { ending: { kind: "stuck", notes: "n", reason: JSON.stringify(result) } });
  process.exit(0);
}
`;

let bin: string;
/** Keeps the one namespace: from another one, processes of the same user would be out of reach. */
let holder: ReturnType<typeof spawn>;
let path: string | undefined;
let server: Running | undefined;
let umask: number;
beforeAll(async () => {
  umask = process.umask(0o022); // the usual one; a stricter one would hide a file the server leaves open
  holder = possible ? spawn("unshare", [...NAMESPACE, "sleep", "600"], { stdio: "ignore" }) : spawn("true");
  await until(() => !possible || readFileSync(`/proc/${holder.pid}/uid_map`, "utf8").split("\n").length > 2, "the namespace");
  bin = mkdtempSync(join(tmpdir(), "tjorch-user-bin-"));
  mkdirSync(join(bin, "tjorch-bin"));
  for (const [name, text] of [["sudo", sudo(holder.pid!)], ["agent.mjs", AGENT], ["tjorch-bin/tjorch", "#!/bin/sh\n"]] as const) writeFileSync(join(bin, name), text);
  for (const name of ["", "sudo", "agent.mjs", "tjorch-bin", "tjorch-bin/tjorch"]) chmodSync(join(bin, name), 0o755); // whatever the umask is here
  path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  process.env.SSH_AUTH_SOCK ??= "/run/keys";
});
afterAll(() => {
  process.umask(umask);
  process.env.PATH = path;
  holder.kill();
});
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function until(check: () => boolean, what: string) {
  for (const end = Date.now() + 15_000; !check(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function start(user = "agent") {
  const home = mkdtempSync(join(tmpdir(), "tjorch-user-"));
  const secrets = ["operator-token", "tjorch.db", "config.toml"].map((name) => join(home, name));
  writeFileSync(join(home, "config.toml"), "[plugin.chat]\ntoken = 'secret'\n");
  const command = join(bin, "agent.mjs");
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: bin }), binDir: join(bin, "tjorch-bin"), tickMs: 30, run: { killGraceMs: 300 }, agents: { apart: { adapter: "claude", command, user, env: { SECRETS: secrets.join(":") } }, own: { command: "true" } }, log: () => {} });
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  const { engine } = server;
  const reason = async (taskId: number) => {
    await until(() => engine.activeWait(taskId)?.kind === "person", "the end of the turn");
    return engine.activeWait(taskId)!.reason;
  };
  return { home, api, engine, reason };
}
/** The processes a turn or a terminal has left. */
const left = (marker: string) => spawnSync(join(bin, "sudo"), ["-n", "-H", "-u", "agent", "--preserve-env=", "--", "sh", "-c", `grep -lszx "TJORCH_RUN=${marker}" /proc/[0-9]*/environ`], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!possible)("an agent that runs as another user", () => {
  it("cannot read the token, the database or the configuration, nor get at them by a child task; the rest works as ever", async () => {
    const { api, engine, reason, home } = await start();
    const theirs = mkdtempSync(join(tmpdir(), "tjorch-user-repo-"));
    chmodSync(theirs, 0o777);
    const repo = join(theirs, "repo");
    execFileSync(join(bin, "sudo"), ["-n", "-H", "-u", "agent", "--preserve-env=", "--", "sh", "-c", `git init -qb main ${repo} && cd ${repo} && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m 1`]);
    const task = engine.createTask({ goal: "look around", agent: "apart", space: spaceAt(engine, repo), writes: [{ directory: ".", worktree: true }] }, person("jo"));
    await api.attach(task.id, { name: "plan.txt", data: new Blob(["the plan"]) });
    const seen = JSON.parse(await reason(task.id));
    expect(seen).toMatchObject({
      uid: 2000, HOME: "/tmp", USER: "agent", sock: null,
      read: ["EACCES", "EACCES", "EACCES"],
      cwd: join(home, "worktrees", `task-${task.id}`, repo.split("/").at(-1)!),
      file: "the plan",
      child: 'this agent runs as the user "agent"; its child tasks need an agent that does so too',
      wrote: true,
    });
    const made = statSync(join(seen.cwd, "made.txt"));
    expect(made.uid).not.toBe(process.getuid!()); // to the kernel, too, it is somebody else
    expect(statSync(join(home, "operator-token")).mode & 0o777).toBe(0o600);
    const { marker } = engine.one("select body ->> '$.mark' marker from runner_records where kind = 'run'")! as { marker: string };
    expect(marker).toMatch(/@agent$/);
    expect(left("nobody@agent")).toBe("");
    expect(left(marker)).toBe(""); // also what had moved to a session of its own
    // A finished task's worktree is taken back by who made it; this one holds work and stays.
    engine.close(task.id, null, person("jo"));
    await new Promise((r) => setTimeout(r, 300));
    expect(readFileSync(join(seen.cwd, "made.txt"), "utf8")).toBe("by the agent");
  });

  it("has the probes of its automations run as that user as well, with nothing of the server's environment", async () => {
    const { api, home } = await start();
    process.env.TJORCH_TEST_SECRET = "token";
    const look = 'printf \'{"key":"%s","title":"t"}\' "$(id -u) $USER [$TJORCH_TEST_SECRET$TJORCH_TOKEN] $(cat "$0" 2>/dev/null || echo refused)"';
    const { automation } = await api.createAutomation({ goal: "g", agent: "apart", writes: [], probe: ["sh", "-c", look, join(home, "operator-token")] });
    expect(await api.runAutomation(automation.id).finally(() => delete process.env.TJORCH_TEST_SECRET)).toMatchObject({ run: { outcome: "finding", output: null } });
    expect((await api.automation(automation.id)).findings[0]!.key).toBe("2000 agent [] refused");
  });

  it("is the same user in the terminal, and is ended with it", async () => {
    const { api, engine, reason } = await start();
    const task = engine.createTask({ goal: "g", agent: "apart", writes: [] }, person("jo"));
    await reason(task.id);
    const { id } = engine.currentSession(task.id)!;
    await api.takeOver(id, "now");
    const { url, protocols } = api.terminal(id);
    const socket = new WS(url, protocols);
    let screen = "";
    socket.on("message", (data) => {
      const m = JSON.parse(String(data)) as TerminalServerMessage;
      screen += m.type === "hello" ? m.replay : m.type === "output" ? m.data : "";
    });
    await until(() => screen.includes("at the terminal as 2000"), "the CLI");
    const { marker } = engine.one("select run || '/' || runner_id || '@agent' marker from terminals where session_id = ?", id)! as { marker: string };
    expect(left(marker)).not.toBe("");
    await api.handBack(id, "done");
    await until(() => engine.one("select 1 from terminals") === undefined, "the end of the terminal");
    expect(left(marker)).toBe("");
    socket.close();
  });

  it("is found and ended by the next server when this one is killed", async () => {
    const { engine, home } = await start();
    const { supervise, endMarked } = await import("@tjorch/runner");
    const marker = `${randomUUID()}/own@agent`;
    const running = supervise({ command: "sleep", args: ["300"], cwd: "/", env: { PATH: "/usr/bin" }, stdin: null, marker, killGraceMs: 100, onLine() {} });
    await until(() => left(marker) !== "", "the process");
    expect(await endMarked([marker])).toEqual({ killed: expect.any(Number), left: [] });
    expect(await running.ended).toMatchObject({ signal: "SIGKILL" });
    void engine, home;
  });
});

describe("what the server stores", () => {
  it("is closed to others from its first start on, whatever the umask", async () => {
    process.umask(0);
    const { home } = await start().finally(() => process.umask(0o022));
    const open = readdirSync(home).filter((name) => name !== "url" && name !== "worktrees" && statSync(join(home, name)).mode & 0o077);
    expect(open).toEqual([]);
  });
});

describe("a user who is no protection", () => {
  it("runs nothing: the server's own user, one who can read the secrets, one sudo does not know", async () => {
    const own = await start(userInfo().username);
    const create = (engine: Running["engine"]) => engine.createTask({ goal: "g", agent: "apart", writes: [] }, person("jo")).id;
    expect(await own.reason(create(own.engine))).toContain("so nothing is kept from the agent");
    await server!.close();
    const unknown = await start("nobody-we-know");
    expect(await unknown.reason(create(unknown.engine))).toMatch(/nothing can be run as the user "nobody-we-know"; see docs\/separate-user.md: .*unknown user/);
  });

  it.skipIf(!possible)("runs nothing: one who can read a secret after all", async () => {
    const { engine, reason, home } = await start();
    chmodSync(join(home, "config.toml"), 0o644);
    const task = engine.createTask({ goal: "g", agent: "apart", writes: [] }, person("jo"));
    expect(await reason(task.id)).toBe(`could not start: the user "agent" can read ${join(home, "config.toml")}`);
    expect(engine.listTurns(task.id)).toEqual([]);
    expect(existsSync(join(home, "turns/1.jsonl"))).toBe(false);
  });
});
