import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TjorchError } from "@tjorch/client";
import { operatorToken, serve, type Running } from "@tjorch/server";
import { TURN_HELP, turnCommand } from "./agent.js";
import { dataDir, loadConfig } from "./config.js";
import { personCommand, pluginCommand } from "./admin.js";
import { inTurn, out, serverUrl, UsageError } from "./context.js";
import { automationCommand } from "./automations.js";
import { decisionCommand } from "./decisions.js";
import { OVERVIEW, overviewCommand } from "./overview.js";
import { ruleCommand } from "./rules.js";
import { taskCommand } from "./tasks.js";
import { sessionCommand } from "./session.js";

const HELP = `tjorch — run coding agents on tasks

  tjorch serve                                   start the server (API, dispatcher, web UI)
  tjorch open                                    print the link to the web UI
  tjorch status                                  agents, accounts, kinds of contexts, checks, plugins
  tjorch agents [<name>]                         which agents are installed, logged in and usable, and how to add others;
                                                 with a name: the models it can be told to use
  tjorch person list | invite <id> [--name <name>] [--operator] | remove <id>
                                                 who may log in; the invitation is a link with which they set a password
  tjorch plugin list | add <folder|package> | check [<id>|<folder>] | remove <id>
                                                 plugins run inside the server; adding one allows the version it has now
  tjorch pause "<reason>"                        let no turn start; running ones go on
  tjorch unpause [<whose>]                       somebody else's pause is lifted by naming them

  tjorch task new "<goal>" [--agent <name>] [--model <name>] [--title <text>] [--parent <id>] [--project <name>] [--urgent] [--turns <n>] [--tokens <n>]
        [--context <dir>]                        where its instructions come from; default: this directory
        [--provider <id> --context <name>]       the same from a plugin
        [--writes <dir> …] [--worktree [--base <branch>]] [--read-only]
                                                 the checkouts it changes (default: the context), locked for it until
                                                 it is finished, or in a git worktree of its own
  tjorch task list [--state <state>[,<state>…]] [--project <name>] [--all] [--limit <n>]
                                                 your unfinished tasks; done and closed ones only by --state; --all: everybody's
  tjorch task show <id>
  tjorch task log <id> [--turn <seq>] [--follow]  output of the latest (or given) turn
  tjorch task message <id> "<text>"              goes into the next brief; resumes a task waiting for you
  tjorch task attach <id> <file>                 give the agent a file
  tjorch task link <id> <kind> <ref> [--url <url>] [--title <text>] [--state <text>]   what it is about, e.g. pull_request acme/web#12
  tjorch task unsend <message id>                take a message back before a turn got it
  tjorch task resume <id>                        send a waiting task back to work
  tjorch task stop <id>                          stop the running turn
  tjorch task restart <id>                       stop it and start again with an empty context and its notes
  tjorch task assign <id> [--agent <name>] [--model <name>]   from its next turn on
  tjorch task urgent <id> [--off]                start it before all others
  tjorch task close <id> ["<why>"]                end it without a result
  tjorch task reopen <id> "<instructions>"       continue a finished task

  tjorch decision list [--state open|snoozed|answered|withdrawn] [--all]   questions, with what they need to be answered cold
  tjorch decision show <id>                      with its evidence
  tjorch decision answer <id>@<revision>=<option or text> […]   answer one or many in one go; the revision
                                                 is the one the list showed, so an answer never lands on a changed question
  tjorch decision reject <id>@<revision> ["<why>"]   you do not want this done: the task is closed
  tjorch decision take-back <id>@<revision> […]  take answers back within the seconds before they take effect
  tjorch decision later <id> […] --until <time> | --for-task <id> | --check <name> [--arg key=value] [--reason <text>]
  tjorch decision now <id> […]                   bring questions back that you put off
  tjorch rule list
  tjorch rule new --from <decision id> [--yes]   allow without asking what you have just allowed: same class, targets, facts and
                                                 premise; shows all of it first
  tjorch rule new --class <class> --target <what, * for any text> … [--if <fact>=<value> | <fact><=<n> …]
        (--automation <id> | --project <name> | --task <id> | --everywhere) [--until <time>] [--uses <n>] [--title <text>]
        [--premise <check> --arg key=value … | --premise none]   a check the server makes itself before the answer takes effect
  tjorch rule show|pause|activate|revoke <id>    what it allows and what it was used for
  tjorch rule update <id> [the options of new]

  tjorch search <words> [--finished]             tasks, questions, automations and rules; --finished: also what is over
  tjorch references                              what unfinished tasks are about, grouped
  tjorch waits                                   what tasks hang on, and since when
  tjorch contexts                                where instructions can come from
  tjorch events [--after <id>] [--follow]        the event log

  tjorch session takeover <task id> [--now]      take the agent's session; by default after the running turn
  tjorch session attach <task id>                open the session in this terminal (detach with Ctrl-])
  tjorch session handback <task id> "<note>"     give it back; the note goes into the agent's next brief

  tjorch automation new "<goal>" --schedule "<cron>" [--timezone <zone>] [--agent <name>]
        [--context … --writes … as for a task] [--title <text>] [--project <name>] [--probe <program> --probe <argument> …] [--purpose <text>]
        [--scope "<what its tasks may do without asking>"] [--questions <per month>]
        [--remind-after <hours>] [--catch-up <minutes>]
  tjorch automation update <id> [the same options, --goal <text>, --no-probe]
  tjorch automation list
  tjorch automation show <id>                    purpose, scope, questions asked, runs with outcome and cost
  tjorch automation enable|disable|run|remove <id>

A probe runs before any agent and prints one JSON line per finding: {"key": "…", "title": "…", "body": "…"}.
A new key gets a task. While that is at work, and for a week after it, the same key starts nothing.
A key the probe stops reporting is forgotten. Exit codes other than 0 are failed runs.

${TURN_HELP}`;

export async function main(argv: string[]): Promise<number> {
  try {
    const [group, command, ...rest] = argv;
    // Starting the server and printing the link that carries the operator token are not for agents.
    if ((group === "serve" || group === "open") && inTurn()) throw new UsageError(`"tjorch ${group}" is for a person, not for use inside a turn`);
    if (group === "serve") return await serveCommand();
    if (group === "open") return out(`${serverUrl()}/#token=${operatorToken(dataDir())}`), 0;
    if (group === "task" && command) return await taskCommand(command, rest);
    if (group === "decision" && command) return await decisionCommand(command, rest);
    if (group === "automation" && command) return await automationCommand(command, rest);
    if (group === "rule" && command) return await ruleCommand(command, rest);
    if (group === "session" && command) return await sessionCommand(command, rest);
    if (group === "person" && command) return await personCommand(command, rest);
    if (group === "plugin" && command) return await pluginCommand(command, rest);
    if (group === "turn" && command) return await turnCommand(command, rest);
    if (group && OVERVIEW.includes(group)) return await overviewCommand(group, argv.slice(1));
    process.stdout.write(HELP);
    return group === undefined || group === "help" || group === "--help" ? 0 : 2;
  } catch (err) {
    if (err instanceof UsageError || err instanceof TjorchError || (err instanceof Error && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))) {
      const hint = err instanceof TjorchError && err.code === "unreachable" ? ". Is `tjorch serve` running?" : "";
      process.stderr.write(`tjorch: ${err.message}${hint}\n`);
      return 1;
    }
    throw err;
  }
}

async function serveCommand(): Promise<number> {
  const dir = dataDir();
  const config = loadConfig(dir);
  const binDir = resolve(dirname(fileURLToPath(import.meta.url)), "../bin");
  // The signal handlers are in place before the server recovers anything, so a stop during startup is orderly too.
  let running: Running | undefined;
  let stopRequested = false;
  let finished!: () => void;
  const done = new Promise<void>((r) => (finished = r));
  const shutdown = () => {
    if (stopRequested) return;
    stopRequested = true;
    process.stdout.write("stopping running turns…\n");
    if (running) void running.close().then(finished);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  running = await serve({ dataDir: dir, binDir, ...config });
  if (stopRequested) return await running.close(), 0;
  out(
    `tjorch is running at ${running.url}\n  data: ${dir}\n  agents: ${Object.keys(config.agents).join(", ") || "(none configured)"}\n  plugins: ${running.plugins.names.join(", ") || "(none)"}\n  web UI: run \`tjorch open\` for the link`,
  );
  await done;
  return 0;
}
