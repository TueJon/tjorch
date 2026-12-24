import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { within, type AccountReading } from "@tjorch/core";
import type { AccountInquiry } from "./adapters/index.js";
import type { Program } from "./user.js";

/** Asks programs how much of the account they use is used, without a turn. */
export class Inquiries {
  /** The programs that are asked now: what ends one, and when it is gone. */
  private readonly open = new Map<() => void, Promise<unknown>>();

  async ask(program: Program & { cwd: string }, inquiry: AccountInquiry, timeoutMs: number): Promise<AccountReading> {
    const { answer, gone, end } = talk(program, inquiry);
    this.open.set(end, gone);
    void gone.then(() => this.open.delete(end));
    try {
      return await within(answer, timeoutMs, "the program");
    } finally {
      end();
    }
  }

  /** Ends the programs that have not answered yet. */
  async close(): Promise<void> {
    for (const end of this.open.keys()) end();
    await Promise.all(this.open.values());
  }
}

function talk(program: Program & { cwd: string }, inquiry: AccountInquiry): { answer: Promise<AccountReading>; gone: Promise<void>; end(): void } {
  // A process group of its own, because the program may be a script that starts another.
  const child = spawn(program.command, program.args, { cwd: program.cwd, env: program.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  let kill: NodeJS.Timeout | undefined;
  const end = () => {
    if (kill) return;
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
  const gone = new Promise<void>((resolve) => child.once("close", () => (clearTimeout(kill), resolve())));
  const answer = new Promise<AccountReading>((resolve, reject) => {
    child.once("error", (err) => reject(new Error(`"${program.command}" cannot be started: ${err.message}`)));
    void gone.then(() => reject(new Error("the program ended without an answer")));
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
  return { answer, gone, end };
}
