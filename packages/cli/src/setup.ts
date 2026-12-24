import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { doorOf, serverOf } from "@tjorch/runner";
import { checkSetup, whyNoServer } from "@tjorch/server";
import { dataDir, newConfig, readConfigFile, readConfigText, withAddress, type Config } from "./config.js";
import { agreed, readOptions, UsageError } from "./context.js";
import { isRunning, serverIn } from "./health.js";
import { AGENTS_MACHINE, HERE, problemOf, reporting, reportOn, type Report } from "./report.js";
import { installService, restartOf } from "./service.js";
import { withAgents } from "./split.js";

interface Wishes {
  url?: string;
  agents?: string;
  "agents-user"?: string;
  service?: boolean;
  json?: boolean;
}

/** `tjorch setup`: makes this machine a server, with agents or without, and says what is left to do. What is so already stays. */
export function setupCommand(args: string[]): Promise<number> {
  const { values } = readOptions("tjorch", "setup", args, { url: { type: "string" }, agents: { type: "string" }, "agents-user": { type: "string" }, service: { type: "boolean" }, json: { type: "boolean" } }, { setup: [0, "url", "agents", "agents-user", "service", "json"] });
  return reporting(reportOn(null), values.json, (report) => setUp(report, values));
}

async function setUp(report: Report, { url, agents, "agents-user": user, service, json }: Wishes): Promise<void> {
  const dir = dataDir();
  const whyNot = whyNoServer(dir);
  if (whyNot) {
    if (serverOf(dir)) report.layout = "runner";
    throw new UsageError(whyNot);
  }
  if (agents !== undefined && agents !== "here" && agents !== "elsewhere") throw new UsageError("--agents is `here` or `elsewhere`");
  if (user && agents === "elsewhere") throw new UsageError("--agents-user is for agents on this machine; where they work, `user` in the config.toml over there says it");
  const address = url && doorOf(url).origin;

  const file = join(dir, "config.toml");
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  const changes: string[] = [];
  const text = before === null ? await decided(report, { agents, address, user, json }) : adapted(report, changes, { file, before, agents, address, user });
  if (text === null) return;

  const config = readConfigText(text);
  report.layout = config.runner ? "single" : "server";
  const { problems, notes } = await checkSetup({ dataDir: dir, ...config });
  report.problems.push(...problems.map(problemOf));
  report.notes.push(...notes);
  // What would not start is not written either, so another decision can still be typed.
  if (problems.some(({ stops }) => stops)) return;
  if (text !== before) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
    report.done.push(before === null ? `wrote ${file}` : `${changes.join(" and ")} in ${file}`);
  }

  const unread = text !== before && isRunning(dir);
  const current = !service || (await installService(dir, report));
  report.ok = true;
  if (!current) return;
  if (unread) report.next.push({ on: HERE, ...restartOf(dir) });
  else if (isRunning(dir)) await sayWhatIsLeft(dir, config, report);
  else report.next.push({ on: HERE, run: "tjorch serve", why: "it runs until you end it; with --service it would start with this machine" });
}

/** The first `config.toml`, once somebody has said where the agents work. */
async function decided(report: Report, { agents, address, user, json }: { agents?: "here" | "elsewhere"; address?: string; user?: string; json?: boolean }): Promise<string | null> {
  const question = "Do agents also work on this machine?";
  if (!agents && !user && (json || !process.stdin.isTTY)) return report.missing.push({ flag: "--agents", values: ["here", "elsewhere"], question }), null;
  return newConfig({ agents: agents ?? (user || (await agreed(question)) ? "here" : "elsewhere"), url: address, user });
}

/** A `config.toml` that is there, with what was asked for. Whatever of that would change or remove what somebody has written is refused. */
function adapted(report: Report, changes: string[], { file, before, agents, address, user }: { file: string; before: string; agents?: string; address?: string; user?: string }): string | null {
  let [text, config] = [before, readConfigFile(file)];
  if (agents === "here" && !config.runner) {
    text = withAgents(before, user);
    config = readConfigText(text);
    changes.push("let agents work on this machine too");
  }
  report.layout = config.runner ? "single" : "server";
  const refused: string[] = [];
  if (agents === "elsewhere" && config.runner) refused.push("it says that agents work on this machine; `tjorch server export` moves the server away from them");
  const others = user ? Object.keys(config.agents).filter((name) => config.agents[name]!.user !== user) : [];
  if (user && !config.runner) refused.push("there are no agents on this machine that could run as somebody else");
  else if (others.length) refused.push(`\`user = "${user}"\` is missing in ${others.map((name) => `[agents.${name}]`).join(" and ")}`);
  const known = !address || config.publicUrls.some((there) => new URL(there).origin === address);
  const reached = known ? text : withAddress(text, address);
  if (reached === null) refused.push(`"${address}" is missing in \`publicUrls\``);
  else if (!known) changes.push(`added ${address} to publicUrls`);
  if (!refused.length) return reached;
  report.problems.push(...refused.map((what) => ({ about: file, text: `${what}. It is yours, and stays as it is` })));
  return null;
}

/** What a server that runs still lacks before somebody can work with it. */
async function sayWhatIsLeft(dir: string, config: Config, { next }: Report): Promise<void> {
  const { api } = serverIn(dir)!;
  const [{ people }, { runners }, { you }] = await Promise.all([api.people(), api.runners(), api.status()]);
  if (!config.runner && !runners.some(({ pairedAt, revokedAt }) => pairedAt && !revokedAt)) {
    const { address, code, until } = await api.inviteRunner({});
    next.push({ on: AGENTS_MACHINE, run: `tjorch runner pair ${address} ${code}`, until, why: "`tjorch runner invite` prints a new code" });
  }
  const [address] = config.publicUrls;
  if (!address) next.push({ on: HERE, run: "tjorch open", why: "prints the address of the web interface, which logs you in", needsPerson: true });
  else if (config.login === "password" && !people.some(({ joined }) => joined)) next.push({ on: HERE, run: `tjorch person invite ${you.id}`, why: `prints a link with which you set your password for ${address}`, needsPerson: true });
}
