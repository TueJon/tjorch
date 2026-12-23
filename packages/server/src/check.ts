import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { MIGRATIONS, whyUnreadable } from "@tjorch/core";
import { agentdock } from "@tjorch/agentdock";
import { damagedDatabase, lostDatabase } from "./backups.js";
import { firstDock } from "./first-dock.js";
import { freeGb, unwritable } from "./gate.js";
import { onPath } from "./manifest.js";
import { addedPlugin, namedPlugin, type Described } from "./plugins.js";
import type { ServeOptions } from "./serve.js";

/** Something `checkSetup` found. `stops`: the server would not start. Otherwise it starts without what is broken. */
export interface SetupProblem {
  about: string;
  problem: string;
  stops: boolean;
}

/**
 * What is wrong with an installation, as far as that can be told without starting it. Runs no plugin, needs no
 * server and changes nothing; one may be running. `notes` are no problems, but good to know before a start.
 */
export async function checkSetup(options: Pick<ServeOptions, "dataDir" | "agents" | "defaultAgent" | "minFreeGb" | "dock" | "login" | "plugins" | "plugin">): Promise<{ problems: SetupProblem[]; notes: string[] }> {
  const { dataDir, agents, defaultAgent, minFreeGb = 0, login = "password", plugins = [], plugin: settings = {} } = options;
  const problems: SetupProblem[] = [];
  const notes: string[] = [];
  const add = (about: string, stops: boolean, problem: string) => void problems.push({ about, problem, stops });

  const disk = cannotWrite(dataDir);
  if (disk) add("the data directory", true, `nothing can be written to ${dataDir}: ${disk}`);
  const free = freeGb(nearest(dataDir));
  if (free < minFreeGb) add("the disk", false, `only ${free.toFixed(1)} GB are free where ${dataDir} is; no turn starts with less than ${minFreeGb} GB (minFreeGb in config.toml)`);

  const { unreadable, schema, dock, added } = readDatabase(dataDir);
  if (unreadable) add("the database", true, unreadable);
  else if (schema > 0 && schema < MIGRATIONS.length) notes.push(`the next start changes the schema of the database from ${schema} to ${MIGRATIONS.length}, after making a copy of it in ${join(dataDir, "backups")}`);

  const docks = agentdock();
  const stops = async (about: string, look: () => Promise<unknown>) => look().catch((err: Error) => add(about, true, err.message));
  await stops("agentdock", () => docks.check());
  await stops("the first dock", () => firstDock(docks, { named: options.dock, before: dock, create: async () => "" }));

  // Another user has a PATH of their own; whether they can run it is found out when a turn starts.
  const absent = Object.entries(agents).filter(([, { command, user }]) => !user && !(command.includes("/") ? existsSync(command) : onPath(command)));
  const others = Object.keys(agents).filter((name) => !absent.some(([gone]) => gone === name));
  for (const [name, { command }] of absent) {
    const problem = `there is no program "${command}"${command.includes("/") ? "" : " on the PATH of this shell"}`;
    // Nobody needs every agent the first configuration names.
    if (!others.length) add(`agent ${name}`, false, problem);
    else notes.push(`agent ${name}: ${problem}${name === defaultAgent ? `. Tasks that name no agent would get it; \`defaultAgent = "${others[0]}"\` in config.toml changes that` : ""}`);
  }

  const found: Described[] = [...plugins.map((specifier) => namedPlugin(specifier, dataDir, settings)), ...(await Promise.all(added.map((row) => addedPlugin(row, dataDir, settings))))];
  let loginMissing = login !== "password";
  for (const [i, plugin] of found.entries()) {
    const problem = plugin.problem ?? (found.findIndex((p) => p.id === plugin.id) < i ? `another plugin is named "${plugin.id}"` : await syntaxProblem(plugin.main));
    if (problem) add(`plugin ${plugin.id}`, false, problem);
    // A module without a manifest says its name only when it runs, so it may be the one.
    else if (plugin.id === login || plugin.version === null) loginMissing = false;
  }
  if (loginMissing) add("the login", false, `config.toml names "${login}", and no plugin of that name can run; nobody but the operator could log in`);
  return { problems, notes };
}

/** The directory itself, or the next one above it that is there. */
const nearest = (dir: string): string => (existsSync(dir) ? dir : nearest(dirname(dir)));

/** Why the server could not keep anything in its directory, or could not make it. */
function cannotWrite(dataDir: string): string | null {
  if (existsSync(dataDir)) return unwritable(dataDir);
  try {
    accessSync(nearest(dataDir), constants.W_OK | constants.X_OK);
    return null;
  } catch (err) {
    return (err as Error).message.split(", ")[0]!;
  }
}

/** What the start will find in the database, read without changing it. */
function readDatabase(dataDir: string): { unreadable: string | null; schema: number; dock?: string; added: Array<Record<string, unknown>> } {
  const path = join(dataDir, "tjorch.db");
  if (!existsSync(path)) return { unreadable: lostDatabase(dataDir), schema: 0, added: [] };
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const unreadable = whyUnreadable(db) ?? (db.prepare("pragma user_version").get()!.user_version === 0 ? lostDatabase(dataDir) : null);
    if (unreadable) return { unreadable, schema: 0, added: [] };
    const has = (table: string) => db.prepare("select 1 from sqlite_master where name = ?").get(table) !== undefined;
    return {
      unreadable,
      schema: Number(db.prepare("pragma user_version").get()!.user_version),
      dock: has("meta") ? (db.prepare("select value from meta where key = 'dock'").get()?.value as string | undefined) : undefined,
      added: has("plugins") ? db.prepare("select * from plugins order by allowed_at").all() : [],
    };
  } catch (err) {
    return { unreadable: damagedDatabase(dataDir, err).message, schema: 0, added: [] };
  } finally {
    db.close();
  }
}

/** Lets Node read a module without running it. */
async function syntaxProblem(main: string): Promise<string | null> {
  if (/\.m?ts$/.test(main)) {
    try {
      return stripTypeScriptTypes(readFileSync(main, "utf8")), null;
    } catch (err) {
      return `its module cannot be read: ${(err as Error).message.trim()}`;
    }
  }
  return promisify(execFile)(process.execPath, ["--check", main], { cwd: dirname(main) }).then(
    () => null,
    (err: { stderr?: string }) => `its module cannot be read: ${/^\w*Error.*$/m.exec(err.stderr ?? "")?.[0] ?? err.stderr}`,
  );
}
