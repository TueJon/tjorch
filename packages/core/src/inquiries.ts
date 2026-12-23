import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { accountsOf, type Accounts } from "./accounts.js";
import { adapterOf, type AccountInquiry, type AccountReading, type AgentConfig } from "./adapters/index.js";
import { agentEnvironment, type EnvironmentOptions } from "./environment.js";
import { within } from "./patience.js";
import { asUser, type Program } from "./user.js";

/** An account is asked about at most this often. */
const EVERY_MS = 10 * 60_000;

export interface InquiriesOptions {
  agents: Record<string, AgentConfig>;
  accounts: Accounts;
  /** Turns running on an account. */
  running: (account: string) => number;
  environment: Omit<EnvironmentOptions, "user">;
  log?: (message: string) => void;
  /** How long a program may take to answer. Default 20 seconds. */
  timeoutMs?: number;
}

/**
 * Asks programs how much of an account is used, where nothing is known: no turn has run on it yet, or its quota has
 * started anew since. Only programs that can say so without a turn, one at a time, and never beside a turn on the
 * account, which reports by itself and shares the login.
 */
export class Inquiries {
  private readonly asked = new Map<string, number>();
  /** The last thing that went wrong, so that it is logged once and not every ten minutes. */
  private readonly problems = new Map<string, string>();
  private current: Promise<void> | null = null;
  private end: (() => void) | undefined;
  private closed = false;

  constructor(private readonly options: InquiriesOptions) {}

  /** Called on every tick. Starts the next question that is due, if none is open. */
  poll(): void {
    if (this.current || this.closed) return;
    const { agents, accounts, running } = this.options;
    const due = (account: string) => Date.now() - (this.asked.get(account) ?? -Infinity) >= EVERY_MS && running(account) === 0 && accounts.isUnknown(account);
    for (const [name, config] of Object.entries(agents)) {
      const inquiry = adapterOf(config)?.inquire;
      const account = inquiry && accountsOf(name, config).find(due);
      if (!inquiry || account === undefined) continue;
      this.asked.set(account, Date.now());
      this.current = this.ask(config, account, inquiry()).finally(() => (this.current = null));
      return;
    }
  }

  /** Resolves when no question is open. */
  async idle(): Promise<void> {
    await this.current;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.end?.();
    await this.current;
  }

  private async ask(config: AgentConfig, account: string, inquiry: AccountInquiry): Promise<void> {
    const { accounts, environment, log, timeoutMs = 20_000 } = this.options;
    const user = config.user ?? null;
    const env = agentEnvironment({ ...environment, user }, config.env, accounts.env(account));
    try {
      accounts.noteAll(account, await within(this.talk(asUser(user, { command: config.command, args: inquiry.args, cwd: null, env }), inquiry), timeoutMs, "the program"));
      this.problems.delete(account);
    } catch (err) {
      const problem = (err as Error).message;
      if (this.closed || this.problems.get(account) === problem) return;
      this.problems.set(account, problem);
      log?.(`how much of the account "${account}" is used stays unknown: ${problem}`);
    } finally {
      this.end?.();
    }
  }

  private talk(program: Program & { cwd: string }, inquiry: AccountInquiry): Promise<AccountReading> {
    return new Promise((resolve, reject) => {
      // A process group of its own, because the program may be a script that starts another.
      const child = spawn(program.command, program.args, { cwd: program.cwd, env: program.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
      let kill: NodeJS.Timeout | undefined;
      this.end = () => {
        this.end = undefined;
        child.stdin.end(); // it leaves by itself when nobody talks to it any more
        kill = setTimeout(() => {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // it is gone, or belongs to another user and has lost its stdin
          }
        }, 2000).unref();
      };
      child.stdin.on("error", () => {}); // it ended before it had read everything; `close` says so
      child.once("error", (err) => reject(new Error(`"${program.command}" cannot be started: ${err.message}`)));
      child.once("close", () => (clearTimeout(kill), reject(new Error("the program ended without an answer"))));
      const send = (line: string) => void child.stdin.write(`${line}\n`);
      createInterface({ input: child.stdout }).on("line", (line) => {
        try {
          const reading = inquiry.line(line, send);
          if (reading) resolve(reading);
        } catch (err) {
          reject(err as Error);
        }
      });
      send(inquiry.begin);
    });
  }
}
