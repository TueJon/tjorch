import { existsSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { TjorchClient, TjorchError } from "@tjorch/client";
import { BUILD, PROTOCOL } from "@tjorch/core";
import { checkMachine, checkRunnerHome, doorOf, identityAt, openRunnerHome, runAlone, RunnerRecords } from "@tjorch/runner";
import { dataDir, loadMachineConfig, machineConfig, type MachineConfig } from "./config.js";
import { agreed, out, readOptions, UsageError } from "./context.js";
import { binDir, untilStopped } from "./foreground.js";
import { print, type Report } from "./report.js";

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

/** `tjorch runner pair`: lets a server start agents on this machine. */
export async function pairCommand(args: string[]): Promise<number> {
  const { positionals, values } = readOptions("runner", "pair", args, { name: { type: "string" }, yes: { type: "boolean" }, json: { type: "boolean" } }, { pair: [2, "name", "yes", "json"] });
  const [address, code] = positionals;
  if (!address || !code) throw new UsageError("`tjorch runner pair` needs the address of the server and a code; `tjorch runner invite` over there prints the whole command");
  const report: Report = { ok: false, layout: "runner", done: [], missing: [], problems: [], next: [] };
  try {
    await pair(report, { ...values, address, code });
  } catch (err) {
    if (!(err instanceof Error) || !(err instanceof TjorchError || err instanceof UsageError || err.constructor === Error)) throw err;
    report.problems.push({ about: err instanceof TjorchError ? "the server" : "this machine", text: err.message });
  }
  return print(report, values.json);
}

async function pair(report: Report, { address, code, name, yes, json }: { address: string; code: string; name?: string; yes?: boolean; json?: boolean }): Promise<void> {
  const dir = dataDir();
  const { origin } = doorOf(address);
  const finished = () => {
    report.ok = true;
    report.next.push({ on: "this machine", run: "tjorch runner" });
  };
  if (identityAt(dir, (identity) => identity.isPairedWith(origin, code))) return finished();
  checkRunnerHome(dir);
  const config = machineConfig(dir);
  const api = new TjorchClient({ url: origin });
  const { operator, build, protocol } = await api.pairRunner(code);
  if (protocol !== PROTOCOL) throw new UsageError(`the server has tjorch ${build} and this machine ${BUILD}, and they do not understand each other; bring the older one up to date`);
  const { problems, docks } = await checkMachine(config);
  report.problems.push(...problems.map(({ about, problem }) => ({ about, text: problem })));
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
  finished();
}

/** The agents of a machine, each with the user it runs as. */
function agentsOf({ agents }: MachineConfig): string {
  const own = userInfo().username;
  return Object.entries(agents).map(([name, { user }]) => `${name} (as ${user ?? own})`).join(", ") || "no agent so far";
}
