import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { MIGRATIONS, whyUnreadable } from "@tjorch/core";
import { agentdock } from "@tjorch/agentdock";
import { damagedDatabase, lostDatabase } from "./backups.js";
import { firstDock } from "./first-dock.js";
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
export async function checkSetup(options: Pick<ServeOptions, "dataDir" | "agents" | "dock" | "login" | "plugins" | "plugin">): Promise<{ problems: SetupProblem[]; notes: string[] }> {
  const { dataDir, agents, login = "password", plugins = [], plugin: settings = {} } = options;
  const problems: SetupProblem[] = [];
  const notes: string[] = [];
  const add = (about: string, stops: boolean, problem: string) => void problems.push({ about, problem, stops });

  const { unreadable, schema, dock, added } = readDatabase(dataDir);
  if (unreadable) add("the database", true, unreadable);
  else if (schema > 0 && schema < MIGRATIONS.length) notes.push(`the next start changes the schema of the database from ${schema} to ${MIGRATIONS.length}, after making a copy of it in ${join(dataDir, "backups")}`);

  const docks = agentdock();
  const stops = async (about: string, look: () => Promise<unknown>) => look().catch((err: Error) => add(about, true, err.message));
  await stops("agentdock", () => docks.check());
  await stops("the first dock", () => firstDock(docks, { named: options.dock, before: dock, create: async () => "" }));

  for (const [name, { command, user }] of Object.entries(agents)) {
    // Another user has a PATH of their own; whether they can run it is found out when a turn starts.
    if (!user && !(command.includes("/") ? existsSync(command) : onPath(command))) add(`agent ${name}`, false, `there is no program "${command}"${command.includes("/") ? "" : " on the PATH of this shell"}`);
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
