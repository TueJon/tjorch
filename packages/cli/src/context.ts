import { existsSync, openAsBlob, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { TjorchClient, type NewAttachment, type Reference } from "@tjorch/client";
import { LOGIN_FILE, serverOf } from "@tjorch/runner";
import { dataDir } from "./config.js";

export const AGENT_ONLY = "inside a turn you can save checkpoints (tjorch turn checkpoint), create child tasks (tjorch task new) and end the turn (tjorch turn …)";

/** A mistake in how the CLI was called; printed without a stack trace. */
export class UsageError extends Error {}

/** Where `tjorch login` keeps what it was given. */
export const loginFile = () => join(dataDir(), LOGIN_FILE);

/** The server that has let this command line in with `tjorch login`, and the token it knows it by. */
export function savedLogin(): { url: string; token: string } | null {
  try {
    return JSON.parse(readFileSync(loginFile(), "utf8")) as { url: string; token: string };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new UsageError(`${loginFile()} cannot be read (${(err as Error).message}); remove it and log in again with \`tjorch login\``);
  }
}

/** The server commands are for, and the token with which they are given: `login` is whether that comes from `tjorch login`. */
export function server(): { url: string; token: string; login: boolean } {
  const dir = dataDir();
  const kept = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim() : "");
  const saved = savedLogin();
  // $TJORCH_URL is set for agents; `url` is what the running server wrote down.
  const url = process.env.TJORCH_URL || kept("url") || saved?.url;
  if (!url) {
    const works = serverOf(dir);
    throw new UsageError(works ? `this machine works for ${works}; to give commands from here as well, log in: tjorch login ${works}` : "tjorch is not running. Start it with: tjorch serve");
  }
  // An agent's command line never sends what a person is known by: inside a turn only the turn's token counts.
  if (inTurn()) return { url, token: "", login: false };
  const login = !!saved && URL.parse(url)?.origin === saved.url;
  return { url, token: login ? saved.token : kept("operator-token"), login };
}

/** Inside a turn the CLI acts as the agent: it may save checkpoints, create child tasks and end its turn, nothing else. */
export const inTurn = () => (process.env.TJORCH_TURN && process.env.TJORCH_TOKEN ? { turn: Number(process.env.TJORCH_TURN), token: process.env.TJORCH_TOKEN } : null);

/** What an agent may do in its turn, or null outside of one. The runner on its machine answers, whether the server can be reached or not. */
export function ownTurn() {
  const turn = inTurn();
  return turn && new TjorchClient({ url: process.env.TJORCH_RUNNER ?? "" }).turn(turn);
}

export const client = () => new TjorchClient(server());

export const out = (text: string) => void process.stdout.write(text + "\n");

/** Asks for texts nobody else is to see: what is typed does not appear. Without a terminal it reads one line for each. */
export async function askSecrets(questions: string[]): Promise<string[]> {
  const lines = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _encoding, done) => done() }), terminal: process.stdin.isTTY });
  lines.on("SIGINT", () => (lines.close(), process.stderr.write("\n"), process.exit(130)));
  const typed = lines[Symbol.asyncIterator]();
  const answers: string[] = [];
  for (const question of questions) {
    process.stderr.write(question);
    const { value, done } = (await typed.next()) as IteratorResult<string, undefined>;
    process.stderr.write("\n");
    if (done) throw new UsageError("nothing was typed; nothing has been changed");
    answers.push(value);
  }
  lines.close();
  return answers;
}

/** Asks somebody at a terminal. Only a yes is one. */
export function agreed(question: string): Promise<boolean> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  lines.on("SIGINT", () => (lines.close(), process.stderr.write("\n"), process.exit(130)));
  return new Promise((resolve) => {
    lines.once("close", () => resolve(false));
    lines.question(`${question} [y/N] `, (answer) => (resolve(/^y(es)?$/i.test(answer.trim())), lines.close()));
  });
}

type Options = NonNullable<ParseArgsConfig["options"]>;
type Read<T extends Options> = ReturnType<typeof parseArgs<{ args: string[]; allowPositionals: true; options: T }>>;

/**
 * Reads the arguments of `group command`. Whatever the command would not use is refused, not ignored:
 * a dropped word or option means something else happens than what was typed. `takes` names the options and the number of words of each command.
 */
export function readOptions<T extends Options>(group: string, command: string, args: string[], options: T, takes: Record<string, [words: number, ...options: Array<keyof T & string>]>): Read<T> {
  const read = parseArgs({ args, allowPositionals: true, options, tokens: true });
  const given = read.tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  const twice = given.find((name, i) => given.indexOf(name) !== i && !options[name]!.multiple);
  if (twice) throw new UsageError(`--${twice} is given twice`);
  const known = takes[command];
  if (known) {
    const [words, ...names] = known;
    const unused = given.find((name) => !names.includes(name));
    if (unused) throw new UsageError(`\`${group} ${command}\` takes no --${unused}`);
    if (read.positionals.length > words) throw new UsageError(`do not know what to do with "${read.positionals[words]}"; a text of several words needs quotes`);
  }
  return read as unknown as Read<T>;
}

/** Refuses an option that says nothing without another one. */
export function belongs(values: Record<string, unknown>, option: string, to: string): void {
  if (values[option] !== undefined && values[to] === undefined) throw new UsageError(`--${option} belongs to --${to}`);
}

export function needCount(value: string | undefined, option: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new UsageError(`--${option} needs a whole number, not "${value}"`);
  return Number(value);
}

export const needId = (value: string | undefined, what = "a task id"): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`expected ${what}`);
  return id;
};

export const needText = (value: string | undefined, what: string): string => {
  if (!value?.trim()) throw new UsageError(`expected ${what}`);
  return value;
};

/** What becomes of the unfinished children of a task that is closed or rejected. */
export const CHILDREN_OPTIONS = { "with-children": { type: "boolean" }, "keep-children": { type: "boolean" } } as const;

/** Ends a task with what these options say; without them the server asks if there are such children. */
export async function endWithChildren<T>(values: { "with-children"?: boolean; "keep-children"?: boolean }, end: (children?: "close" | "keep") => Promise<T>): Promise<T> {
  if (values["with-children"] && values["keep-children"]) throw new UsageError("--with-children and --keep-children are opposites");
  return end(values["with-children"] ? "close" : values["keep-children"] ? "keep" : undefined).catch((err) => {
    throw err.code === "unfinished_children" ? new UsageError(`${err.message} Repeat it with --with-children or --keep-children`) : err;
  });
}

/** An ISO time, or a time from now such as `+30m`, `+2h`, `+1d`. */
export function parseTime(value: string): string {
  const relative = /^\+(\d+)([smhd])$/.exec(value);
  if (relative) return new Date(Date.now() + Number(relative[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2] as "s" | "m" | "h" | "d"]).toISOString();
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new UsageError(`cannot read the time "${value}"; use ISO 8601 (2026-01-31T09:00:00Z) or a time from now (+30m, +2h, +1d)`);
  return new Date(time).toISOString();
}

/** `--arg key=value` and the like: numbers, true, false and null are read as such, everything else as text. */
export function readArgs(pairs: string[] = []): Record<string, unknown> {
  const args = pairs.map((pair): [string, unknown] => {
    const at = pair.indexOf("=");
    if (at < 1) throw new UsageError(`expected key=value, got "${pair}"`);
    const value = pair.slice(at + 1);
    return [pair.slice(0, at), /^(-?(0|[1-9]\d*)(\.\d+)?|true|false|null)$/.test(value) ? JSON.parse(value) : value];
  });
  const twice = args.find(([key], i) => args.findIndex(([other]) => other === key) !== i);
  if (twice) throw new UsageError(`"${twice[0]}" is given twice`);
  return Object.fromEntries(args);
}

/** How far a thing outside is, to stand behind its name: " (open, checks failed, review changes requested)". */
export function standing({ state, details }: Reference): string {
  const words = [state, details?.draft && "draft", details?.checks && `checks ${details.checks}`, details?.review && `review ${details.review.replace("_", " ")}`].filter(Boolean);
  return words.length ? ` (${words.join(", ")})` : "";
}

/** A file as attachments are sent: it is read while it goes out. */
export async function openFile(path: string): Promise<NewAttachment> {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new UsageError(existsSync(path) ? `"${path}" is not a file; only files can be attached` : `there is no file "${path}"`);
  const types: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json" };
  return { name: basename(path), mediaType: types[extname(path).toLowerCase()], data: await openAsBlob(path) };
}
