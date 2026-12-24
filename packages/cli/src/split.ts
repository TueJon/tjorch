// One `config.toml` says what the server does and what may run on its machine. When the two part, or come together, so do their settings, with what somebody has written beside them.
import { userInfo } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { DEFAULT_MACHINE_CONFIG, MACHINE, MACHINE_COMMENTS, SERVER, SERVER_TABLES, withUser } from "./config.js";
import { UsageError } from "./context.js";

/** What stays together in a `config.toml`: a setting or the head of a table with the comment right above it, or else a comment or an empty line. */
interface Part {
  text: string;
  /** The setting it belongs to, or the table; null of a comment by itself. */
  key: string | null;
  inTable: boolean;
}

function partsOf(text: string): Part[] {
  const parts: Part[] = [];
  let [comment, begun, table] = ["", "", null as string | null];
  const add = (text: string, key: string | null) => text && parts.push({ text, key, inTable: table !== null });
  for (const line of (text.endsWith("\n") ? text : `${text}\n`).split(/(?<=\n)/)) {
    if (!begun && /^\s*#/.test(line)) comment += line;
    else if (!begun && !line.trim()) {
      add(comment, null);
      add(line, null);
      comment = "";
    } else {
      begun += line;
      const key = keyOf(begun);
      if (key === null) continue; // it goes on in the next line
      if (/^\s*\[/.test(begun)) table = key;
      add(comment + begun, table ?? key);
      comment = begun = "";
    }
  }
  add(comment, null);
  return parts;
}

function keyOf(statement: string): string | null {
  try {
    return Object.keys(parse(statement))[0]!;
  } catch {
    return null;
  }
}

/** Never two empty lines in a row, and none at either end. */
const textOf = (parts: Part[]): string =>
  parts
    .filter(({ text }, i) => text.trim() || parts[i - 1]?.text.trim())
    .map(({ text }) => text)
    .join("")
    .replace(/\n+$/, "\n");

const EMPTY: Part = { text: "\n", key: null, inTable: false };

type Side = "server" | "machine";

/** Some settings are for both, and one that nobody knows is left to the machine, which says so. */
const isOf = (side: Side, key: string): boolean => (side === "server" ? key in SERVER : key in MACHINE || !(key in SERVER));

/** A comment by itself is known to be about the one or the other only if tjorch has written it. */
const belongsTo = (side: Side, { text, key }: Part): boolean => {
  if (key !== null) return isOf(side, key);
  return !text.trim() || !(side === "server" ? MACHINE_COMMENTS : SERVER_TABLES).includes(text);
};

/** A text has to say what was meant, or somebody has written it in a way nobody has thought of. */
function checked(text: string, meant: Record<string, unknown>): string {
  let said: unknown;
  try {
    said = { ...parse(text) };
  } catch {
    // It is not what was meant.
  }
  if (!isDeepStrictEqual(said, meant)) throw new UsageError("config.toml is written in a way that tjorch cannot take apart; put each setting on lines of its own, those outside of tables first");
  return text;
}

/** Of a server that goes to another machine: what goes with it, and what stays with the agents, if some work beside it. */
export function splitConfig(text: string): { server: string; machine: string | null } {
  const { runner, ...settings } = parse(text) as Record<string, unknown>;
  const parts = partsOf(text);
  const of = (side: Side) => Object.fromEntries(Object.entries(settings).filter(([key]) => isOf(side, key)));
  // The name of the user is another one over there, and the records go on with this one.
  const here = { person: userInfo().username, ...of("server"), runner: false };
  let server = textOf(parts.map((part) => (part.key === "runner" ? { ...part, text: part.text.replace(/^([ \t]*runner\s*=\s*)\w+/m, "$1false") } : part)).filter((part) => belongsTo("server", part)));
  if (settings.person === undefined) server = withSetting(server, "person", JSON.stringify(here.person));
  if (runner === undefined) server = withSetting(server, "runner", "false");
  return { server: checked(server, here), machine: runner === false ? null : checked(textOf(parts.filter((part) => belongsTo("machine", part))), of("machine")) };
}

/**
 * Of a server with agents beside it, out of that of each. What both say is said once then: by the machine, if it is not only the
 * default. But for how long files are kept, the server says alone: with it they are also those that people have attached.
 */
export function joinConfig(server: string, machine = DEFAULT_MACHINE_CONFIG): string {
  const ofServer = partsOf(server).map((part) => (part.key === "runner" ? { ...part, text: part.text.replace(/^[ \t]*runner\s*=\s*\w+(?:  (?= +#))?/m, "# runner = false") } : part));
  const { runner: _, ...there } = parse(server) as Record<string, unknown>;
  const here = parse(machine) as Record<string, unknown>;
  const holds = (side: Side, key: string) => (key === "keepFilesDays" ? side === "server" : !(key in there && key in here) || (side === "machine") !== isDeepStrictEqual(here[key], MACHINE[key as keyof typeof MACHINE]));
  const known = [DEFAULT_MACHINE_CONFIG.split("\n", 1)[0]!, ...ofServer.map(({ text }) => text.trim())];
  const ofMachine = partsOf(machine).filter(({ text, key }) => key !== null || !text.trim() || !known.includes(text.trim()));
  const said = [ofServer.filter(({ key }) => key === null || holds("server", key)), ofMachine.filter(({ key }) => key === null || holds("machine", key))];
  const [outside, inside] = [false, true].map((inTable) => said.flatMap((parts) => [...parts.filter((part) => part.inTable === inTable), EMPTY]));
  return checked(textOf([...outside!, ...inside!]), { ...there, ...Object.fromEntries(Object.entries(here).filter(([key]) => holds("machine", key))) });
}

/** Of a server that gets agents of its own. What it says of some already is what they are. */
export function withAgents(text: string, user?: string): string {
  const some = Object.keys(parse(text)).some((key) => !(key in SERVER));
  return joinConfig(text, some ? "" : user ? withUser(DEFAULT_MACHINE_CONFIG, user) : DEFAULT_MACHINE_CONFIG);
}

/** With a setting that is not in it: where a comment mentions it, or else at the top, below what is said there. */
function withSetting(text: string, key: string, value: string): string {
  const mentioned = new RegExp(`^# ${key} = \\S+( +#)?`, "m");
  return mentioned.test(text) ? text.replace(mentioned, (_, comment?: string) => `${key} = ${value}${comment ? `  ${comment}` : ""}`) : text.replace(/^(?:[ \t]*(?:#.*)?\r?\n)*/, (head) => `${head}${key} = ${value}\n`);
}
