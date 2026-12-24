import { existsSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { TjorchClient } from "@tjorch/client";
import { BUILD, PROTOCOL } from "@tjorch/core";
import { askToStop, checkMachine, checkRoom, checkRunnerHome, doorOf, identityAt, isServerHome, openRunnerHome, runAlone, RunnerRecords, statusOf, type RunAt, type RunnerStatus } from "@tjorch/runner";
import { dataDir, loadMachineConfig, machineConfig, type MachineConfig } from "./config.js";
import { agreed, needCount, out, readOptions, UsageError } from "./context.js";
import { binDir, untilStopped } from "./foreground.js";
import { isRunning } from "./health.js";
import { HERE, problemOf, reporting, reportOn, type Report } from "./report.js";
import { installService } from "./service.js";

/** `tjorch runner`: the agents of this machine work for the server that has let it in, until somebody stops it. */
export function runCommand(): Promise<number> {
  const dir = dataDir();
  checkRunnerHome(dir);
  const config = machineConfig(dir);
  const log = (message: string) => void process.stderr.write(message + "\n");
  return untilStopped(
    () => runAlone({ ...config, dataDir: dir, binDir, log }),
    ({ server }) => out(`this machine works for ${server}\n  data: ${dir}\n  agents: ${Object.keys(config.agents).join(", ") || "(none configured)"}`),
  );
}

/** `tjorch runner status` and `stop`: a look at the runner of this machine, and its end. Neither needs the server. */
export async function hereCommand(command: string, args: string[]): Promise<number> {
  const { values } = readOptions("runner", command, args, { json: { type: "boolean" }, "when-idle": { type: "string" } }, { status: [0, "json"], stop: [0, "when-idle"] });
  const dir = dataDir();
  if (command === "status") return status(dir, values.json);
  return stop(dir, needCount(values["when-idle"], "when-idle") ?? 0);
}

function status(dir: string, json?: boolean): number {
  const now = statusOf(dir);
  if (json) return out(JSON.stringify(now, null, 2)), 0;
  if (now.server === null) {
    out(isServerHome(dir) ? `${dir} is the directory of a server, whose runner is part of it; \`tjorch status\` shows it` : "no server has let this machine in yet; `tjorch runner invite` at the server prints the command for it");
    return 0;
  }
  out(`this machine works for ${now.server}`);
  if (!now.running) out(now.startedAt ? `not running; it was started last at ${now.startedAt}` : "not running; `tjorch runner` starts it");
  else if (now.connection) out(now.connection.why === null ? `connected since ${now.connection.since}` : `no connection since ${now.connection.since}: ${now.connection.why}`);
  if (now.stopsBy) out(`stops when nothing runs any more, at ${now.stopsBy} at the latest`);
  if (now.runs.length > 0) out(`${now.running ? "runs" : "was cut off, which the next start tells the server"}: ${now.runs.map(named).join(", ")}`);
  else if (now.running) out("nothing runs");
  if (now.undelivered) {
    const { ended, others } = now.undelivered;
    const parts = [...ended.map((run) => `the end of ${named(run)}`), ...(others > 0 ? [`${others} other ${others === 1 ? "record" : "records"}`] : [])];
    if (parts.length > 0) out(`the server does not have yet: ${parts.join(", ")}`);
  }
  return 0;
}

const named = ({ purpose, task }: RunAt): string => (task === null ? `a ${purpose}` : `a ${purpose} of task ${task}`);

async function stop(dir: string, minutes: number): Promise<number> {
  const { running, startedAt } = statusOf(dir);
  if (!running || !startedAt || !askToStop(dir, startedAt, new Date(Date.now() + minutes * 60_000))) throw new UsageError("the runner of this machine does not run");
  // It is gone when nothing runs, or when somebody has started it again already.
  const until = async (what: (now: RunnerStatus) => boolean) => {
    for (let now = statusOf(dir); ; now = statusOf(dir)) {
      if (!now.running || now.startedAt !== startedAt || what(now)) return now;
      await new Promise((r) => setTimeout(r, 300));
    }
  };
  // Until the runner has taken note, it may still begin something.
  const { runs } = await until((now) => now.stopsBy !== null);
  out(runs.length > 0 && minutes > 0 ? `this machine takes nothing more; the runner stops when the ${runs.length} running have ended, in ${minutes} minutes at the latest` : "the runner stops");
  await until(() => false);
  out("stopped");
  return 0;
}

/** `tjorch runner pair`: lets a server start agents on this machine. */
export async function pairCommand(args: string[]): Promise<number> {
  const { positionals, values } = readOptions("runner", "pair", args, { name: { type: "string" }, service: { type: "boolean" }, yes: { type: "boolean" }, json: { type: "boolean" } }, { pair: [2, "name", "service", "yes", "json"] });
  const [address, code] = positionals;
  if (!address || !code) throw new UsageError("`tjorch runner pair` needs the address of the server and a code; `tjorch runner invite` over there prints the whole command");
  return reporting(reportOn("runner"), values.json, (report) => pair(report, { ...values, address, code }));
}

async function pair(report: Report, { address, code, name, service, yes, json }: { address: string; code: string; name?: string; service?: boolean; yes?: boolean; json?: boolean }): Promise<void> {
  const dir = dataDir();
  const { origin } = doorOf(address);
  const finished = async () => {
    if (service) await installService(dir, report);
    else if (!isRunning(dir)) report.next.push({ on: HERE, run: "tjorch runner", why: "it runs until you end it; with --service it would start with this machine" });
    report.ok = true;
  };
  if (identityAt(dir, (identity) => identity.isPairedWith(origin, code))) return finished();
  checkRunnerHome(dir);
  const config = machineConfig(dir);
  const api = new TjorchClient({ url: origin });
  const { operator, build, protocol } = await api.pairRunner(code);
  if (protocol !== PROTOCOL) throw new UsageError(`the server has tjorch ${build} and this machine ${BUILD}, and they do not understand each other; bring the older one up to date`);
  const { problems, notes, docks } = await checkMachine(config);
  report.problems.push(...[...checkRoom(dir, config.minFreeGb), ...problems].map(problemOf));
  report.notes.push(...notes);
  if (problems.some(({ stops }) => stops)) return;

  const directories = config.directories.includes("/") ? "in every directory their user may use" : config.directories.length ? `in ${config.directories.join(", ")}` : "nowhere else";
  const facts = `${origin} is run by ${operator}. It could start ${agentsOf(config)} here, in ${docks.length ? `the docks ${docks.join(", ")}` : "a dock that is made for it"} and ${directories}, and have done with them what their user may do on this machine.`;
  const question = "Let this server start agents here?";
  if (!yes) {
    if (json || !process.stdin.isTTY) return void report.missing.push({ flag: "--yes", values: [], question: `${facts} ${question}` });
    out(facts);
    if (!(await agreed(question))) throw new UsageError("it is not let in, and nothing has been changed");
  }

  const { db, identity, close } = openRunnerHome(dir, config);
  try {
    const records = new RunnerRecords(db);
    const { runner } = await api.pairRunner(code, { id: identity.id, key: identity.ask().public, name: name ?? null, host: hostname(), rev: records.rev, boots: records.boots() });
    identity.letIn({ server: origin, id: runner!.id, code });
    report.done.push(`paired with ${origin} as "${runner!.name}"`);
  } finally {
    close();
  }
  const file = join(dir, "config.toml");
  if (!existsSync(file)) {
    loadMachineConfig(dir);
    report.done.push(`wrote ${file}, which says what may run here`);
  }
  await finished();
}

/** The agents of a machine, each with the user it runs as. */
function agentsOf({ agents }: MachineConfig): string {
  const own = userInfo().username;
  return Object.entries(agents).map(([name, { user }]) => `${name} (as ${user ?? own})`).join(", ") || "no agent so far";
}
