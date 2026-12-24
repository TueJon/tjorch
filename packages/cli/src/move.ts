import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { MOVED } from "@tjorch/runner";
import { checkSetup, exportServer, importServer, undoExport } from "@tjorch/server";
import { dataDir, loadConfig, readConfigText, readMachineConfigText } from "./config.js";
import { needCount, needText, out, readOptions, UsageError } from "./context.js";
import { serverIn } from "./health.js";
import { stopServer } from "./operate.js";
import { HERE, problemOf, reporting, reportOn, type Report } from "./report.js";
import { removeService, serviceOf } from "./service.js";
import { joinConfig, splitConfig } from "./split.js";

const START = { on: HERE, run: "tjorch setup --service", why: "starts it, now and with this machine, and says what is left to do; `tjorch serve` runs it until you end it" };

/** `tjorch server export` and `import`: the server goes to another machine, and the agents stay where they are. */
export async function moveCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("tjorch server", command, args, { undo: { type: "boolean" }, "when-idle": { type: "string" }, json: { type: "boolean" } }, { export: [1, "undo", "when-idle", "json"], import: [1, "json"] });
  const { undo, json } = values;
  const file = (what: string) => resolve(needText(positionals[0], what));
  let work: (report: Report) => Promise<void>;
  if (command === "import") {
    const from = file("the file `tjorch server export` has written");
    work = (report) => importFrom(report, from);
  } else if (undo) {
    if (positionals.length || values["when-idle"] !== undefined) throw new UsageError("`tjorch server export --undo` takes nothing else");
    work = takeBack;
  } else {
    const to = file("the file to write");
    const minutes = needCount(values["when-idle"], "when-idle") ?? 60;
    work = (report) => exportTo(report, to, minutes, json ? () => {} : out);
  }
  return reporting(reportOn(null), json, work);
}

/** Each part is read as it will be where it goes to, so nothing is found wrong after the move. */
function split(text: string): { server: string; machine: string | null } {
  readConfigText(text);
  const parts = splitConfig(text);
  readConfigText(parts.server);
  if (parts.machine !== null) readMachineConfigText(parts.machine);
  return parts;
}

async function exportTo(report: Report, file: string, minutes: number, say: (text: string) => void): Promise<void> {
  const dir = dataDir();
  if (!existsSync(dirname(file))) throw new UsageError(`there is no directory ${dirname(file)}`);
  const service = serviceOf(dir);
  let stopped = false;
  const stop = async () => {
    const running = serverIn(dir);
    if (!running) return;
    await stopServer(dir, running.api, minutes, say);
    stopped = true;
  };
  try {
    const written = await exportServer({ dataDir: dir, file, split, stop, beforeMove: () => leaveService(dir, report) });
    report.done.push(written ? `wrote ${file}, which is the whole server` : "finished an export that was cut off; the file it had written is the whole server");
  } catch (err) {
    if (existsSync(join(dir, MOVED))) report.next.push({ on: HERE, run: `tjorch server export ${file}`, why: "finishes it; `tjorch server export --undo` takes it back" });
    else if (stopped) report.next.push({ ...(serviceOf(dir) ? { on: HERE, run: service!.restart } : START), why: "nothing has moved, and the server that was stopped for this goes on here" });
    throw err;
  }
  const agents = existsSync(join(dir, "runner.db"));
  report.ok = true;
  report.layout = agents ? "runner" : null;
  report.done.push(`put what belonged to the server here into ${join(dir, MOVED)}; delete that when it works over there, and not before`);
  report.notes.push("the file opens the server to whoever reads it, with its keys and the hashes of all passwords: carry it over a way nobody else sees, and delete it when it has been imported");
  const { plugins } = readConfigText(readFileSync(join(dir, MOVED, "config.toml"), "utf8"));
  const own = plugins.filter((plugin) => /^[.~/]/.test(plugin));
  if (own.length) report.notes.push(`\`plugins\` names directories of this machine, which have to be on the other one too: ${own.join(", ")}`);
  report.next.push({ on: "the machine it goes to", run: `tjorch server import ${basename(file)}`, why: "once tjorch and the file are there" });
  if (agents) report.next.push({ on: HERE, run: `tjorch runner pair <address> <code>${service ? " --service" : ""}`, why: "lets the agents here go on, with their worktrees and sessions; the server prints it with address and code once it runs over there" });
}

async function takeBack(report: Report): Promise<void> {
  const dir = dataDir();
  const kept = undoExport(dir, split);
  report.ok = true;
  report.layout = loadConfig(dir).runner ? "single" : "server";
  report.done.push(`the server is back in ${dir}, as it was`);
  if (kept) report.notes.push(`what the config.toml of this machine has said meanwhile is in ${kept}, and does not count any more`);
  report.notes.push("if it has been imported somewhere, end it there for good: both would go on from the same state");
  report.next.push(START);
}

async function importFrom(report: Report, file: string): Promise<void> {
  const dir = dataDir();
  const own = join(dir, "config.toml");
  const joined = (server: string, runner: boolean) => {
    const text = runner ? joinConfig(server, existsSync(own) ? readFileSync(own, "utf8") : undefined) : server;
    readConfigText(text);
    return text;
  };
  const { finished, runner, aside } = await importServer({ dataDir: dir, file, join: joined, beforeMove: () => leaveService(dir, report) });
  const config = loadConfig(dir);
  report.ok = true;
  report.layout = config.runner ? "single" : "server";
  report.done.push(finished ? `finished an import into ${dir} that was cut off` : `the server is in ${dir} now`);
  if (runner) report.done.push(`the runner of this machine, "${runner}", is part of it, with its worktrees and sessions`);
  if (aside) report.done.push(`put what was there before into ${aside}; delete that when the server works`);
  const { problems, notes } = await checkSetup({ dataDir: dir, ...config });
  report.problems.push(...problems.map(problemOf));
  report.notes.push(...notes);
  report.next.push(START);
}

/** What the service of a data directory starts is not there any more. */
async function leaveService(dir: string, report: Report): Promise<void> {
  if (serviceOf(dir)) report.done.push(`removed the service ${await removeService(dir)}`);
}
