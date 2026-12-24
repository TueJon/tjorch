import type { Accounts } from "./accounts.js";
import type { Engine } from "./engine.js";
import { passes } from "./mend.js";
import { readingOf, type Runners } from "./runners.js";

/** An account is asked about at most this often. */
const EVERY_MS = 10 * 60_000;

export interface InquiriesOptions {
  engine: Engine;
  runners: Pick<Runners, "ready" | "ask">;
  accounts: Accounts;
  /** Turns running on an account of a runner. */
  running: (runner: string, account: string) => number;
  log?: (message: string) => void;
}

/**
 * Has programs asked how much of an account is used, where nothing is known: no turn has run on it yet, its quota has
 * started anew since, or a person has said that it is no longer true. Only programs that can say so without a turn, one at
 * a time on each machine, and never beside a turn on the account.
 */
export class Inquiries {
  private readonly asked = new Map<string, number>();
  /** The last thing that went wrong, so that it is logged once and not every ten minutes. */
  private readonly problems = new Map<string, string>();
  private readonly open = new Map<string, Promise<void>>();

  constructor(private readonly options: InquiriesOptions) {}

  /** Called on every tick. Asks each runner the next question that is due, if none is open there. */
  poll(): void {
    for (const runner of this.options.runners.ready().keys()) {
      const due = this.open.has(runner) ? null : this.due(runner);
      if (due) this.open.set(runner, this.ask(runner, due).finally(() => this.open.delete(runner)));
    }
  }

  /** Resolves when no question is open. */
  async idle(): Promise<void> {
    await Promise.all(this.open.values());
  }

  private due(runner: string): { agent: string; account: string } | null {
    const { engine, accounts, running } = this.options;
    for (const { name, quotas, accounts: own } of engine.machines.of(runner)?.agents ?? []) {
      const account = quotas && own.find((account) => Date.now() - (this.asked.get(`${runner} ${account}`) ?? -Infinity) >= EVERY_MS && running(runner, account) === 0 && accounts.on(runner).isUnknown(account));
      if (account) return { agent: name, account };
    }
    return null;
  }

  private async ask(runner: string, due: { agent: string; account: string }): Promise<void> {
    const { engine, runners, accounts, log } = this.options;
    const key = `${runner} ${due.account}`;
    this.asked.set(key, Date.now());
    try {
      accounts.on(runner).noteAll(due.account, readingOf(await runners.ask(runner, "quotas", due), engine.now()));
      this.problems.delete(key);
    } catch (err) {
      // Nobody was asked: the runner is away, or a turn has just begun.
      if (passes(err)) return void this.asked.delete(key);
      const problem = (err as Error).message;
      if (this.problems.get(key) === problem) return;
      this.problems.set(key, problem);
      log?.(`how much of the account "${due.account}" is used stays unknown: ${problem}`);
    }
  }
}
