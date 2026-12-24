// What goes on when the shell is closed: `tjorch serve` or `tjorch runner` as a service of the user, never of the system.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { serverOf, statusOf } from "@tjorch/runner";
import { dataDir } from "./config.js";
import { out, readOptions, UsageError } from "./context.js";
import { binDir } from "./foreground.js";
import { healthOf, isRunning } from "./health.js";
import { HERE, type Report } from "./report.js";

/** What the service manager of a system is told, and what it is asked. */
interface Manager {
  file: string;
  text: string;
  /** The part of the text that names the data directory. */
  home: string;
  /** Now, and from now on with the machine or the login. */
  start(): Promise<void>;
  /** Ends it, which lets running turns be written down, and forgets it. */
  end(): Promise<void>;
  /** Whether its process runs, and if not, why. */
  state(): Promise<{ running: boolean; why: string }>;
  /** What a person types to start it anew, and to read what it says. */
  restart: string;
  log: string;
  /** Takes note of a changed file while it runs, and what a person types so that it counts. */
  changed(): Promise<{ run: string; why: string }>;
}

const MARK = "Written by tjorch";
/** The server needs up to 45 seconds to end its agents. */
const STOP_SECONDS = 90;

const run = async (command: string, ...args: string[]): Promise<string> =>
  (
    await promisify(execFile)(command, args, { timeout: (STOP_SECONDS + 30) * 1000 }).catch((err: Error & { stderr?: string; code?: unknown }) => {
      throw new UsageError(err.code === "ENOENT" ? `there is no \`${command}\` here, so nothing can be made a service; let whatever starts programs on this machine start tjorch` : `\`${[command, ...args].join(" ")}\` failed: ${err.stderr?.trim() || err.message}`);
    })
  ).stdout;

/** A service reads no profile of a shell, so it gets the PATH of this one: what is not on it, no agent finds. */
function pathHere(): string {
  const path = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const node = dirname(process.execPath);
  // Managers of Node versions can put a directory on the PATH that is gone with the shell.
  return (path.includes(node) ? path : [node, ...path]).join(delimiter);
}

/** The last thing tjorch itself has said, in the output of a service. */
const lastWords = (output: string): string | undefined => output.split("\n").findLast((line) => line.startsWith("tjorch: "))?.slice("tjorch: ".length);

function systemd(name: string, command: string, dir: string): Manager {
  const unit = `${name}.service`;
  const systemctl = (...args: string[]) => run("systemctl", "--user", ...args);
  // `%` begins a placeholder of systemd, and in a command `$` a variable.
  const quoted = (text: string) => `"${text.replace(/["\\]/g, "\\$&").replaceAll("%", "%%")}"`;
  const home = `Environment=${quoted(`TJORCH_HOME=${dir}`)}`;
  const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd/user", unit);
  const server = command === "serve";
  return {
    file,
    home,
    text: `# ${MARK}, which writes it anew when it is set up again. What you change with \`systemctl --user edit ${name}\` stays.
[Unit]
Description=tjorch, ${server ? "an orchestrator for coding agents" : "the agents of this machine"}
# Without a limit a full disk or a bad update would leave the service down for good after five tries.
StartLimitIntervalSec=0

[Service]
Environment=${quoted(`PATH=${pathHere()}`)}
${home}
ExecStart=${quoted(join(binDir, "tjorch")).replaceAll("$", "$$$$")} ${command}
# \`tjorch ${server ? "" : "runner "}stop\` ends with 0 and is meant; everything else is started again.
Restart=on-failure
RestartSec=5
# Only tjorch hears of a stop. It ends the agents itself, so that their tasks go on at the next start.
KillMode=mixed
TimeoutStopSec=${STOP_SECONDS}
# If one process of an agent takes too much memory, that process ends and not everything else with it.
OOMPolicy=continue
# For tjorch and all agents together. Above the first they get slower, above the second something is killed.
MemoryHigh=70%
MemoryMax=85%
${server ? `# Lets the server say so afterwards if that something was the server itself.\nExecStopPost=-${quoted(join(binDir, "ended-for-memory")).replaceAll("$", "$$$$")}\n` : ""}
[Install]
WantedBy=default.target
`,
    start: async () => {
      await systemctl("daemon-reload");
      await systemctl("enable", "--now", unit);
    },
    end: async () => {
      await systemctl("disable", "--now", unit);
      rmSync(file);
      await systemctl("daemon-reload");
    },
    state: async () => {
      const { ActiveState, Result } = Object.fromEntries((await systemctl("show", unit, "--property=ActiveState,Result")).split("\n").map((line) => line.split("=", 2))) as Record<string, string>;
      if (ActiveState === "active" || ActiveState === "reloading") return { running: true, why: "" };
      const said = await run("journalctl", "--user", `--unit=${unit}`, "--lines=20", "--output=cat").catch(() => "");
      return { running: false, why: (Result !== "success" && lastWords(said)) || `it is ${ActiveState} (${Result})` };
    },
    restart: `systemctl --user restart ${name}`,
    log: `journalctl --user -u ${name} -f`,
    changed: async () => {
      await systemctl("daemon-reload");
      return { run: `systemctl --user restart ${name}`, why: "the service has changed, which counts from its next start on" };
    },
  };
}

function launchd(name: string, command: string, dir: string): Manager {
  const domain = `gui/${process.getuid!()}`;
  const file = join(homedir(), "Library/LaunchAgents", `${name}.plist`);
  const log = join(homedir(), "Library/Logs", `${name}.log`);
  const text = (value: string) => `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</string>`;
  const home = `<key>TJORCH_HOME</key>${text(dir)}`;
  return {
    file,
    home,
    text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK}, which writes it anew when it is set up again. -->
<plist version="1.0">
<dict>
  <key>Label</key>${text(name)}
  <key>ProgramArguments</key><array>${text(join(binDir, "tjorch"))}${text(command)}</array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>${text(pathHere())}
    ${home}
  </dict>
  <key>RunAtLoad</key><true/>
  <!-- A stop somebody has asked for ends with 0 and is meant; everything else is started again. -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ExitTimeOut</key><integer>${STOP_SECONDS}</integer>
  <key>StandardOutPath</key>${text(log)}
  <key>StandardErrorPath</key>${text(log)}
</dict>
</plist>
`,
    start: async () => {
      // It may be known and have ended, and then it cannot be made known again.
      await run("launchctl", "bootout", `${domain}/${name}`).catch(() => {});
      await run("launchctl", "bootstrap", domain, file);
    },
    end: async () => {
      await run("launchctl", "bootout", `${domain}/${name}`).catch(() => {});
      rmSync(file);
    },
    state: async () => {
      const said = await run("launchctl", "print", `${domain}/${name}`).catch(() => "");
      if (/^\s*state = running$/m.test(said)) return { running: true, why: "" };
      return { running: false, why: (existsSync(log) && lastWords(readFileSync(log, "utf8"))) || `launchd says ${/^\s*(last exit code = .+)$/m.exec(said)?.[1] ?? "nothing of it"}` };
    },
    restart: `launchctl kickstart -k ${domain}/${name}`,
    log: `tail -f ${log}`,
    changed: async () => ({ run: `launchctl bootout ${domain}/${name}`, why: "the service has changed, which counts from its next start on; type the same command again after this one" }),
  };
}

/** What the service of a data directory is or would be. */
function managerOf(dir: string): Manager {
  const [name, command] = serverOf(dir) ? (["tjorch-runner", "runner"] as const) : (["tjorch", "serve"] as const);
  return (process.platform === "darwin" ? launchd : systemd)(name, command, dir);
}

function installed({ file, home }: Manager): boolean {
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  return text.includes(MARK) && text.includes(home);
}

/** What makes a running server read `config.toml` again. */
export function restartOf(dir: string): { run: string; why: string } {
  const manager = managerOf(dir);
  const why = "config.toml is read at the start";
  return installed(manager) ? { run: manager.restart, why } : { run: "tjorch stop", why: `${why}; start it again the way it was started before` };
}

/** The service of a data directory, if there is one. */
export function serviceOf(dir: string): { restart: string } | null {
  const manager = managerOf(dir);
  return installed(manager) ? manager : null;
}

/** Why the service of a data directory does not run. Null if it does, or if there is none. */
export async function serviceTrouble(dir: string): Promise<string | null> {
  const manager = managerOf(dir);
  if (!installed(manager)) return null;
  const { running, why } = await manager.state();
  return running ? null : `it is installed (${manager.file}) and does not run: ${why}`;
}

/** Makes what a data directory is for a service, unless it is one, and waits until it does its work. One that runs is never started anew: it says false if that is still to be done. */
export async function installService(dir: string, report: Report): Promise<boolean> {
  const manager = managerOf(dir);
  const { file, home, text } = manager;
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  if (before !== null && !before.includes(MARK)) throw new UsageError(`${file} is there, and tjorch has not written it. It stays as it is; move it away if a new one shall take its place`);
  if (before !== null && !before.includes(home)) throw new UsageError(`${file} is the service of another data directory; \`tjorch service remove\` there makes room`);
  const running = before !== null && (await manager.state()).running;
  if (!running && isRunning(dir)) throw new UsageError(`tjorch runs on ${dir} already, and not as a service; \`tjorch ${serverOf(dir) ? "runner " : ""}stop\` ends it, then this can be typed again`);
  if (before !== text) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    report.done.push(`wrote ${file}`);
  }
  if (running) {
    if (before !== text) report.next.push({ on: HERE, ...(await manager.changed()) });
  } else {
    await manager.start();
    await ready(dir, manager);
    report.done.push("started it as a service, which starts with this machine from now on");
  }
  if (await endsWithLogin()) report.next.push({ on: HERE, run: "loginctl enable-linger", why: "without it the service ends with your last login on this machine, and starts with the next one" });
  if (process.platform === "darwin") report.notes.push("macOS lets no service into Desktop, Documents and Downloads: let the tasks of repositories that lie there work in worktrees (`tjorch space update <id> --worktree`)");
  return !running || before === text;
}

/** Waits until the server can start turns, or the runner has its connection. */
async function ready(dir: string, manager: Manager): Promise<void> {
  const whyNot = async () => {
    if (serverOf(dir) === null) return existsSync(join(dir, "url")) ? await healthOf(readFileSync(join(dir, "url"), "utf8").trim()).then(({ reason }) => reason, (err: Error) => err.message) : "it has not started so far";
    const { connection } = statusOf(dir);
    return connection ? connection.why : "it has not started so far";
  };
  for (const until = Date.now() + 60_000; ; await new Promise((resolve) => setTimeout(resolve, 300))) {
    const [why, state] = [await whyNot(), await manager.state()];
    if (!state.running) throw new UsageError(`the service has started and ended again: ${state.why}`);
    if (why === null) return;
    if (Date.now() > until) throw new UsageError(`the service runs, and is not ready after a minute: ${why}. \`${manager.log}\` shows what it says`);
  }
}

/** Whether systemd ends the services of this user when nobody is logged in as them. */
const endsWithLogin = async (): Promise<boolean> => process.platform !== "darwin" && (await run("loginctl", "show-user", userInfo().username, "--property=Linger").catch(() => "")).trim() === "Linger=no";

export const removeService = async (dir: string): Promise<string> => {
  const manager = managerOf(dir);
  if (!installed(manager)) throw new UsageError("there is no service for this data directory");
  await manager.end();
  return manager.file;
};

/** `tjorch service status` and `remove`, for the data directory they are typed for. */
export async function serviceCommand(command: string | undefined, args: string[]): Promise<number> {
  if (!command) throw new UsageError("`tjorch service` needs `status` or `remove`");
  readOptions("service", command, args, {}, { status: [0], remove: [0] });
  const dir = dataDir();
  if (command === "remove") return out(`removed ${await removeService(dir)}; what it ran has ended, and ${dir} is as it was`), 0;
  const manager = managerOf(dir);
  if (!installed(manager)) return out(`there is no service for ${dir}; ${serverOf(dir) ? "the `tjorch runner pair …` this machine was let in with" : "`tjorch setup`"} makes one with --service`), 0;
  const { running, why } = await manager.state();
  out(`${manager.file} ${running ? "runs" : `does not run: ${why}`}\nwhat it says: ${manager.log}\nto start it anew: ${manager.restart}`);
  return 0;
}
