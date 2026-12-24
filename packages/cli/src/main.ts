import { TjorchError } from "@tjorch/client";
import { BUILD } from "@tjorch/core";
import { reportFullHeap, serve } from "@tjorch/server";
import { TURN_HELP, turnCommand } from "./agent.js";
import { dataDir, loadConfig } from "./config.js";
import { personCommand, pluginCommand } from "./admin.js";
import { inTurn, out, savedLogin, server, UsageError } from "./context.js";
import { automationCommand } from "./automations.js";
import { decisionCommand } from "./decisions.js";
import { binDir, untilStopped } from "./foreground.js";
import { checkCommand } from "./check.js";
import { hereCommand, pairCommand, runCommand } from "./machine.js";
import { loginCommand, logoutCommand } from "./login.js";
import { moveCommand } from "./move.js";
import { OPERATE, operateCommand } from "./operate.js";
import { OVERVIEW, overviewCommand } from "./overview.js";
import { instructionsCommand } from "./instructions.js";
import { spaceCommand } from "./spaces.js";
import { taskCommand } from "./tasks.js";
import { runnerCommand } from "./runner.js";
import { serviceCommand } from "./service.js";
import { sessionCommand } from "./session.js";
import { setupCommand } from "./setup.js";

const FOR_PERSONS = ["open", "login", "logout", "setup", "check", "service", "server", ...OPERATE];

const HELP = `tjorch — run coding agents on tasks

  tjorch serve                                   start the server (API, dispatcher, web UI)
  tjorch setup [--url <address>] [--agents here|elsewhere] [--agents-user <name>] [--service] [--json]
                                                 set this machine up: the configuration, with --service one that starts by itself,
                                                 and what is to be done next. --url: the address the server is reached at from
                                                 outside; --agents elsewhere: none work on this machine
  tjorch check [--json]                          whether all of it works, from the configuration to the machines with the agents;
                                                 changes nothing
  tjorch service status | remove                 the service \`--service\` has made: whether it runs, and how to get rid of it
  tjorch stop [--when-idle <minutes>]            stop the server; with --when-idle no turn starts any more, and the running
                                                 ones get that long to end. Those that are cut off go on at the next start
  tjorch backup <file>                           a copy of the database, also while the server runs
  tjorch server export <file> [--when-idle <minutes>] [--json]
                                                 move the server to another machine: stop it when the running turns have ended, in
                                                 60 minutes at the latest, and write all of it to a file. The agents stay here
  tjorch server import <file> [--json]           on the other machine: the server of that file is here from now on. If this
                                                 machine has agents that work for it, they become part of it
  tjorch server export --undo                    take an export back, as long as nobody works with the server over there
  tjorch --version                               the version of this command; \`tjorch status\` says that of the running server
  tjorch open                                    print the link to the web UI
  tjorch login <address> [--name <name>]         give commands to a server from another machine, such as the one with the agents:
                                                 let this command line in as you, in a browser where you are logged in
  tjorch logout                                  end that
  tjorch status                                  agents, accounts, checks, plugins, and what about the server gets tight
  tjorch storage                                 what is stored, by space and task, how fast it grows, and what would make room
  tjorch agents [<name>] [--runner <runner>]     which agents are installed, logged in and usable, and how to add others;
                                                 with a name: the models it can be told to use
  tjorch usage [--by day|project|space|task|automation|agent|model] [--from <day>] [--to <day>] [--space <id>] [--limit <n>]
                                                 tokens and turns; --by day,project combines a day with one other. Default: the last 30 days, by day
  tjorch quotas                                  what is used of each account's quota, when it starts anew, when that was measured,
                                                 credits, and which account a new task gets
  tjorch person list | invite <id> [--name <name>] [--operator] | remove <id> | name <your name> | password
                                                 who may log in; the invitation is a link with which they set a password
  tjorch runner list | invite [--name <name>] [--replaces <runner>] | default <runner> | revoke <runner> | lost <runner> [--yes]
                                                 the machines with the agents; the invitation is a command that is run on one more
                                                 of them, --replaces: instead of one that is gone or has lost its data;
                                                 default: where new spaces begin, that of a new person among them;
                                                 lost: end the turns of one that does not come back, here
  tjorch runner pair <address> <code> [--name <name>] [--service] [--yes] [--json]
                                                 on that machine: let the server at this address start agents here;
                                                 --service: and start with this machine from now on
  tjorch runner                                  on that machine: run the agents the server gives work to
  tjorch runner status [--json]                  on that machine: what runs, what the server does not have yet, and why there is no connection
  tjorch runner stop [--when-idle <minutes>]     on that machine: end it and what runs there; --when-idle: let running turns end first
  tjorch plugin list | add <folder|package> | check [<id>|<folder>] | remove <id> [--data]
                                                 plugins run inside the server; adding one allows the version it has now
  tjorch release <account> [--runner <runner>]   lift what holds an account: somebody has logged in or paid, or there is more quota
  tjorch pause "<reason>"                        let no turn start; running ones go on
  tjorch unpause [<whose>]                       somebody else's pause is lifted by naming them

  tjorch task new "<goal>" [--agent <name>] [--model <name>] [--title <text>] [--parent <id>] [--project <name>] [--urgent] [--turns <n>] [--tokens <n>]
        [--space <id>]                           the space it lives in; default: your own
        [--dock <id> …]                          docks it needs besides those every task of the space has
        [--writes <dir> …] [--worktree [--base <branch>] | --in-place] [--read-only] [--runner <runner>]
                                                 the checkouts it changes (default: this directory), locked for it until
                                                 it is finished, or in a git worktree of its own; the space says
                                                 which of the two it is without either option. It is refused if the space
                                                 works on another machine than this one; --runner: the directories are on that
  tjorch task list [--state <state>[,<state>…]] [--space <id>] [--project <name>] [--all] [--limit <n>]
                                                 your unfinished tasks; done and closed ones only by --state; --all: everybody's
  tjorch task show <id>
  tjorch task log <id> [--turn <seq>] [--follow]  output of the latest (or given) turn
  tjorch task message <id> "<text>" [--no-wake]  goes into the next brief and ends what the task waits for, except a question;
                                                 --no-wake: only a note, it goes on waiting
  tjorch task attach <id> <file>                 give the agent a file
  tjorch task link <id> <kind> <ref> [--url <url>] [--title <text>] [--state <text>]   what it is about, e.g. pull_request acme/web#12
  tjorch task unsend <message id>                take a message back before a turn got it
  tjorch task resume <id>                        send a waiting task back to work
  tjorch task stop <id>                          stop the running turn
  tjorch task restart <id>                       stop it and start again with an empty context and its notes
  tjorch task assign <id> [--agent <name>] [--model <name>]   from its next turn on
  tjorch task urgent <id> [--off]                start it before all others
  tjorch task move <id> --to <space> [--dock <id> …]   it starts anew in the entry dock there, with its notes
  tjorch task close <id> ["<why>"] [--with-children | --keep-children]   end it without a result; the options say what
                                                 becomes of unfinished tasks created from it
  tjorch task reopen <id> "<instructions>"       continue a finished task

  tjorch decision list [--state open|snoozed|answered|withdrawn] [--all]   questions, with what they need to be answered cold
  tjorch decision show <id>                      with its evidence
  tjorch decision answer <id>@<revision>=<option or text> […]   answer one or many in one go; the revision
                                                 is the one the list showed, so an answer never lands on a changed question
  tjorch decision reject <id>@<revision> ["<why>"] [--with-children | --keep-children]
                                                 you do not want this done: the task is closed, as by \`tjorch task close\`
  tjorch decision take-back <id>@<revision> […]  take answers back within the seconds before they take effect
  tjorch decision later <id> […] --until <time> | --for-task <id> | --check <name> [--arg key=value] [--reason <text>]
  tjorch decision now <id> […]                   bring questions back that you put off

  tjorch search <words> [--finished]             tasks, questions and automations; --finished: also what is over
  tjorch references                              what unfinished tasks are about, grouped
  tjorch waits                                   what tasks hang on, and since when
  tjorch locks                                   which checkouts tasks keep for themselves, since when, and who waits for them
  tjorch worktrees                               what finished tasks have left behind because it is nowhere else; commit it, move
                                                 it or throw it away, and the worktree goes by itself
  tjorch space list
  tjorch space new <id> --entry <dock> [--runner <runner>] [--with <dock> …] [--on-request <dock> …] [--member <person> …]
        [--title <text>] [--agent <name> [--model <name>]] [--language <tag>] [--worktree | --in-place]
                                                 where tasks live: every one starts in the entry dock and has those named by
                                                 --with; one that asks for it gets those named by --on-request. Members see it.
                                                 --worktree: tasks work in a git worktree of their own unless they say otherwise
  tjorch space show <id>
  tjorch space update <id> [the options of new] [--yes]   with --runner <runner> it goes to another machine; what that means is
                                                 said first, and done after a yes. --with "" stands for no other dock
  tjorch instructions show [--space <id>]        what tjorch tells every agent, besides its dock: the protocol, the text of the
                                                 installation and that of the space, with their sizes
  tjorch instructions brief [--space <id> | --task <id>]   all an agent gets that starts now
  tjorch instructions edit installation|space [--space <id>]   in $VISUAL or $EDITOR
  tjorch instructions save installation|space <file> --revision <n> [--space <id>]
  tjorch instructions versions installation|space [--space <id>]
  tjorch instructions restore installation|space <version> [--space <id>]
  tjorch docks                                   the docks of this machine; make one with \`dock init\` and \`dock link\`
  tjorch events [--after <id>] [--follow]        the event log

  tjorch session takeover <task id> [--now]      take the agent's session; by default after the running turn
  tjorch session attach <task id>                open the session in this terminal (detach with Ctrl-])
  tjorch session handback <task id> "<note>"     give it back; the note goes into the agent's next brief

  tjorch automation new "<goal>" [--schedule "<cron>" [--timezone <zone>] | --webhook | --event <plugin>:<name>] [--agent <name>]
        [--space … --dock … --writes … as for a task] [--title <text>] [--project <name>] [--probe <program> --probe <argument> …] [--purpose <text>]
        [--scope "<what its tasks may do without asking>"] [--remind-after <hours>] [--catch-up <minutes>]
                                                 without a schedule, webhook or event it is started by hand
  tjorch automation update <id> [the same options, --goal <text>, --no-probe, --manual]
  tjorch automation list
  tjorch automation show <id>                    purpose, scope, questions asked, runs with outcome and cost
  tjorch automation enable|disable|run <id>
  tjorch automation duplicate <id>               a copy, switched off
  tjorch automation secret <id>                  a new secret for its webhook; the old one ends
  tjorch automation remove <id>                  its runs and tasks can still be read

A probe runs before any agent and prints one JSON line per finding: {"key": "…", "title": "…", "body": "…"}.
A new key gets a task. While that is at work, and for a week after it, the same key starts nothing.
A key the probe stops reporting is forgotten. Exit codes other than 0 are failed runs.

${TURN_HELP}`;

export async function main(argv: string[]): Promise<number> {
  const [group, command, ...rest] = argv;
  const runs = group === "serve" || (group === "runner" && !command);
  // Whoever reads the output may have seen enough, such as `head`. That ends a command, but never a server or a runner.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") throw err;
      if (!runs) process.exit(0);
    });
  }
  try {
    // Starting what runs agents, setting a machine up, giving it to a server and printing the link that carries the operator token are not for agents.
    const ofHere = group === "runner" && (command === "pair" || command === "stop");
    if ((runs || ofHere || (group && FOR_PERSONS.includes(group))) && inTurn()) throw new UsageError(`"tjorch ${group}${ofHere ? ` ${command}` : ""}" is for a person, not for use inside a turn`);
    if (group === "--version") return out(`tjorch ${BUILD}`), 0;
    if (group === "serve") return await serveCommand();
    if (group === "open") return openCommand();
    if (group === "login") return await loginCommand(argv.slice(1));
    if (group === "logout") return await logoutCommand(argv.slice(1));
    if (group === "setup") return await setupCommand(argv.slice(1));
    if (group === "check") return await checkCommand(argv.slice(1));
    if (group === "service" && command) return await serviceCommand(command, rest);
    if (group === "server" && command) return await moveCommand(command, rest);
    if (group && OPERATE.includes(group)) return await operateCommand(group, argv.slice(1));
    if (group === "task" && command) return await taskCommand(command, rest);
    if (group === "decision" && command) return await decisionCommand(command, rest);
    if (group === "automation" && command) return await automationCommand(command, rest);
    if (group === "instructions" && command) return await instructionsCommand(command, rest);
    if (group === "space" && command) return await spaceCommand(command, rest);
    if (group === "session" && command) return await sessionCommand(command, rest);
    if (group === "person" && command) return await personCommand(command, rest);
    if (group === "runner" && command === "pair") return await pairCommand(rest);
    if (group === "runner" && (command === "status" || command === "stop")) return await hereCommand(command, rest);
    if (group === "runner") return await (command ? runnerCommand(command, rest) : runCommand());
    if (group === "plugin" && command) return await pluginCommand(command, rest);
    if (group === "turn" && command) return await turnCommand(command, rest);
    if (group && OVERVIEW.includes(group)) return await overviewCommand(group, argv.slice(1));
    process.stdout.write(HELP);
    return group === undefined || group === "help" || group === "--help" ? 0 : 2;
  } catch (err) {
    if (err instanceof UsageError || err instanceof TjorchError || (err instanceof Error && ("syscall" in err || ("code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))))) {
      process.stderr.write(`tjorch: ${err.message}${err instanceof TjorchError && !inTurn() ? hintAt(err) : ""}\n`);
      return 1;
    }
    throw err;
  }
}

/** What a person may do about an answer of the server, or about there being none. */
function hintAt({ status }: TjorchError): string {
  const login = savedLogin();
  if (status === 0 && !login) return ". Is `tjorch serve` running?";
  return status === 401 && login ? `. The login of this command line has ended; for a new one: tjorch login ${login.url}` : "";
}

/** The link carries the operator token, but no token of somebody's own: a browser logs in by itself. */
function openCommand(): number {
  const { url, token, login } = server();
  out(token && !login ? `${url}/#token=${token}` : `${url}/`);
  return 0;
}

function serveCommand(): Promise<number> {
  const dir = dataDir();
  const config = loadConfig(dir);
  reportFullHeap(dir);
  return untilStopped(
    () => serve({ dataDir: dir, binDir, ...config }),
    ({ url, plugins }) =>
      out(
        `tjorch is running at ${url}\n  data: ${dir}\n  agents: ${config.runner ? Object.keys(config.agents).join(", ") || "(none configured)" : "on other machines (`tjorch runner list`)"}\n  plugins: ${plugins.names.join(", ") || "(none)"}\n  web UI: run \`tjorch open\` for the link`,
      ),
  );
}
