import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkMachine, checkRoom, serverOf, statusOf, type SetupProblem } from "@tjorch/runner";
import { checkSetup, whyNoServer } from "@tjorch/server";
import { dataDir, machineConfig, readConfig, readConfigFile, type Config } from "./config.js";
import { out, readOptions, UsageError } from "./context.js";
import { healthOf, serverIn } from "./health.js";
import { problemOf, reportOn, saying, type Report } from "./report.js";
import { restartOf, serviceTrouble } from "./service.js";

/** `tjorch check`: whether all of it works, from the configuration to a machine that is connected. Changes nothing. */
export async function checkCommand(args: string[]): Promise<number> {
  const { values } = readOptions("tjorch", "check", args, { json: { type: "boolean" } }, { check: [0, "json"] });
  const dir = dataDir();
  const runner = serverOf(dir) !== null;
  const report = reportOn(runner ? "runner" : null);
  await (runner ? lookAtRunner(dir, report) : lookAtServer(dir, report)).catch((err: Error) => {
    if (!(err instanceof UsageError)) throw err;
    report.problems.push({ about: "config.toml", text: err.message.replace(/^config\.toml:? /, ""), stops: true });
  });
  const trouble = await serviceTrouble(dir);
  if (trouble) report.problems.push({ about: "the service", text: trouble });
  report.ok = !report.problems.length;
  if (values.json) out(JSON.stringify(report, null, 2));
  else say(report, runner ? "the runner" : "the server");
  return report.ok ? 0 : 1;
}

function say({ notes, problems, ok }: Report, what: string): void {
  for (const note of notes) out(note);
  for (const problem of problems) out(`${saying(problem)}${problem.stops ? "" : ` (${what} starts all the same)`}`);
  out(ok ? "nothing is wrong" : problems.some((p) => p.stops) ? `${what} would not start` : `${what} would start, but not everything would work`);
}

const add = (report: Report, { problems, notes }: { problems: SetupProblem[]; notes: string[] }): void => {
  report.problems.push(...problems.map(problemOf));
  report.notes.push(...notes);
};

async function lookAtRunner(dir: string, report: Report): Promise<void> {
  const config = machineConfig(dir);
  add(report, { problems: checkRoom(dir, config.minFreeGb), notes: [] });
  add(report, await checkMachine(config));
  const { server, running, connection } = statusOf(dir);
  if (running && connection?.why) report.problems.push({ about: server!, text: `no connection since ${connection.since}: ${connection.why}` });
}

async function lookAtServer(dir: string, report: Report): Promise<void> {
  const whyNot = whyNoServer(dir);
  if (whyNot) return void report.problems.push({ about: "the server", text: whyNot, stops: true });
  const file = join(dir, "config.toml");
  const there = existsSync(file);
  if (!there) report.notes.push(`there is no ${file} yet; the first start writes one`);
  const config = there ? readConfigFile(file) : readConfig({});
  if (there) report.layout = config.runner ? "single" : "server";
  add(report, await checkSetup({ dataDir: dir, ...config }));
  await lookAtRunning(dir, config, report);
}

/** What only a server that runs can tell: whether it is reached where it should be, by people and by machines. */
async function lookAtRunning(dir: string, config: Config, { problems, notes }: Report): Promise<void> {
  const server = serverIn(dir);
  if (!server) return;
  const here = await healthOf(server.url).catch((err: Error) => void problems.push({ about: "the server", text: `it runs, but at ${server.url} ${err.message}` }));
  if (!here) return;
  if (here.reason) problems.push({ about: "the server", text: here.reason });
  await Promise.all(config.publicUrls.map(async (address) => {
    const wrong = await healthOf(address).then(({ startedAt }) => (startedAt === here.startedAt ? null : "another server of tjorch answers there"), (err: Error) => err.message);
    if (wrong) problems.push({ about: address, text: wrong, ...(wrong.includes("publicUrls") ? { fix: restartOf(dir).run } : {}) });
  }));

  const [{ people }, { runners }, { you }] = await Promise.all([server.api.people(), server.api.runners(), server.api.status()]);
  if (config.publicUrls.length && config.login === "password" && !people.some(({ joined }) => joined)) {
    problems.push({ about: "the login", text: `nobody has set a password so far, so nobody can log in at ${config.publicUrls[0]}`, fix: `tjorch person invite ${you.id}`, needsPerson: true });
  }
  const machines = runners.filter(({ builtIn, revokedAt }) => !builtIn && !revokedAt);
  const away = machines.filter(({ connected }) => !connected);
  if (config.runner || away.length < machines.length) for (const { name, seenAt } of away) notes.push(`the machine "${name}" is not connected${seenAt ? `; it was heard last at ${seenAt}` : ""}`);
  else if (machines.length) problems.push({ about: "the agents", text: `no machine that has some is connected: ${machines.map(({ name }) => name).join(", ")}`, ...(machines.some(({ pairedAt }) => pairedAt) ? {} : { fix: "tjorch runner invite" }) });
  else problems.push({ about: "the agents", text: "there are none on this machine, and no other one has been let in so far", fix: "tjorch runner invite" });
}
