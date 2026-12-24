// A server moves to another machine: into one file here, and out of it there. What belongs to the machine stays where it is.
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { copyDbFile, isBehind, MIGRATIONS, openDb, whyUnreadable } from "@tjorch/core";
import { INCOMING, isServerHome, LOGIN_FILE, lockDirectory, lookInto, MOVED, REPLACED, RUNNER_DATABASE, RUNNER_LOCK, RunnerRecords, serverOf } from "@tjorch/runner";
import { PUSH_KEY, SERVER_LOCK, whyNoServer } from "./home.js";
import { PLUGIN_DATA } from "./plugins.js";

const CONFIG = "config.toml";
const DATABASE = "tjorch.db";
const RUNNERS = "runner.db";
/** A database with the files SQLite puts beside it. It comes last, so nobody finds it without them. */
const filesOf = (database: string): string[] => [`${database}-wal`, `${database}-shm`, database];

/** What goes with the database. Plugins that come from npm are named in `config.toml`, and installed anew. */
const GOES = ["attachments", "plugins", PLUGIN_DATA, PUSH_KEY];
/**
 * What a server has in its directory, in the order in which it is set aside. The database is the last: as long as it is
 * there, no runner takes the directory for its own.
 */
const OF_SERVER = [CONFIG, ...GOES, "operator-token", "url", "backups", ...filesOf(DATABASE)];

/** So much of a file is read and written at once. */
const PIECE = 4 * 1024 * 1024;

/** What a `config.toml` says to the server, as it goes with it, and what to the machine; null where no agents work beside the server. */
export type Split = (config: string) => { server: string; machine: string | null };

interface Moving {
  dataDir: string;
  file: string;
  /** Called when the file is known to be good and nothing has been changed yet: ends what would still work on the directory. If it fails, nothing is changed. */
  beforeMove: () => Promise<void>;
}

/**
 * Writes everything a server consists of to `file`, and sets it aside here: two that go on from the same state would both
 * tell the same machines what to do. What remains is the directory of a runner. `stop` ends the server if it runs, once it
 * is clear that it can be moved. False if an earlier export was cut off after the file had been written; then only the
 * rest of it is done.
 */
export async function exportServer({ dataDir, file, split, stop, beforeMove }: Moving & { split: Split; stop: () => Promise<void> }): Promise<boolean> {
  const path = join(dataDir, DATABASE);
  const moved = existsSync(join(dataDir, MOVED));
  if (!isServerHome(dataDir)) throw new Error(`there is no server in ${dataDir}${moved ? " any more; it has moved to another machine" : ""}`);
  if (existsSync(join(dataDir, INCOMING))) throw new Error(whyNoServer(dataDir)!);
  if (!moved) {
    if (existsSync(file)) throw new Error(`${file} exists already`);
    const schema = schemaOf(path);
    if (schema !== MIGRATIONS.length) throw new Error(`the database has the schema ${schema}, and this version of tjorch ${MIGRATIONS.length}; start the server once with it, then it can be moved`);
    await stop();
  }
  const unlock = lockDirectory(dataDir, SERVER_LOCK);
  try {
    if (moved) return setAside(dataDir, split), false;
    const { server, machine } = split(readFileSync(join(dataDir, CONFIG), "utf8"));
    copyDbFile(path, file, (copy) => {
      copy.exec("begin");
      const runner = runnerIn(copy, machine !== null);
      copy.exec("delete from runner_records; delete from runner_boots");
      if (runner !== null) {
        copy.exec("delete from meta where key = 'runner'");
        nameIt(copy, runner);
      }
      pack(copy, dataDir, server);
      copy.exec("commit");
    });
    try {
      await beforeMove();
      for (const name of filesOf(RUNNERS)) rmSync(join(dataDir, name), { force: true }); // of a runner no server has ever let in, or this could not be one
      mkdirSync(join(dataDir, MOVED), { mode: 0o700 });
    } catch (err) {
      rmSync(file);
      throw err;
    }
    setAside(dataDir, split);
    return true;
  } finally {
    unlock();
  }
}

/** Takes back an export: everything is where it was, and the server can be started here again. Returns where the `config.toml` went that the machine has got meanwhile. */
export function undoExport(dataDir: string, split: Split): string | null {
  const moved = join(dataDir, MOVED);
  if (!existsSync(moved)) throw new Error(`no server has been moved away from ${dataDir}`);
  const elsewhere = serverOf(dataDir);
  if (elsewhere) throw new Error(`this machine works for ${elsewhere} already, which goes on from what was exported here; \`tjorch server export\` over there and \`tjorch server import\` here bring it back`);
  const unlock = lockDirectory(dataDir, SERVER_LOCK);
  try {
    const back = (name: string) => existsSync(join(moved, name)) && renameSync(join(moved, name), join(dataDir, name));
    // With the database it is a server's directory again, in which no runner is let in.
    for (const name of filesOf(DATABASE)) back(name);
    for (const name of [...filesOf(RUNNERS), ...filesOf(`${RUNNERS}.part`), `${CONFIG}.part`]) rmSync(join(dataDir, name), { force: true });
    let keptConfig: string | null = null;
    const [before, now] = [join(moved, CONFIG), join(dataDir, CONFIG)];
    if (existsSync(before) && existsSync(now) && readFileSync(now, "utf8") !== split(readFileSync(before, "utf8")).machine) renameSync(now, (keptConfig = `${now}.machine`));
    for (const name of OF_SERVER) back(name);
    rmdirSync(moved);
    return keptConfig;
  } finally {
    unlock();
  }
}

/** Can be done again if it was cut off. */
function setAside(dataDir: string, split: Split): void {
  const moved = join(dataDir, MOVED);
  const [before, now] = [join(moved, CONFIG), join(dataDir, CONFIG)];
  const { machine } = split(readFileSync(existsSync(before) ? before : now, "utf8"));
  if (!existsSync(join(dataDir, RUNNERS))) keepRunner(dataDir, machine !== null);
  for (const name of OF_SERVER) {
    if (existsSync(join(dataDir, name)) && !existsSync(join(moved, name))) renameSync(join(dataDir, name), join(moved, name));
    if (name === CONFIG && machine !== null && !existsSync(now)) {
      writeFileSync(`${now}.part`, machine, { mode: 0o600 });
      renameSync(`${now}.part`, now);
    }
  }
}

/** The runner that is part of the server, if agents work here or have done so. */
function runnerIn(db: DatabaseSync, builtIn: boolean): string | null {
  const id = db.prepare("select value from meta where key = 'runner'").get()?.value as string | undefined;
  return id !== undefined && (builtIn || new RunnerRecords(db).rev > 0) ? id : null;
}

/** Gives the runner within the server a database of its own, by which it is the same one at the next server. */
function keepRunner(dataDir: string, builtIn: boolean): void {
  const server = new DatabaseSync(join(dataDir, DATABASE), { readOnly: true });
  const file = join(dataDir, RUNNERS);
  const part = `${file}.part`;
  try {
    const id = runnerIn(server, builtIn);
    if (id === null) return;
    for (const name of filesOf(part)) rmSync(name, { force: true });
    closeSync(openSync(part, "wx", 0o600));
    const db = openDb(part, undefined, RUNNER_DATABASE);
    try {
      db.prepare("insert into identity (one, id) values (1, ?)").run(id);
      copyRecords(join(dataDir, DATABASE), db);
    } finally {
      db.close();
    }
  } finally {
    server.close();
  }
  renameSync(part, file);
}

/** What a runner has written down. The tables are the same, whether it is part of a server or by itself. */
function copyRecords(from: string, to: DatabaseSync): void {
  to.prepare("attach ? as other").run(from);
  to.exec("insert into runner_records (kind, name, rev, body) select kind, name, rev, body from other.runner_records; insert into runner_boots (first, boot) select first, boot from other.runner_boots; detach other");
}

function schemaOf(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    return Number(db.prepare("pragma user_version").get()!.user_version);
  } finally {
    db.close();
  }
}

/** "here" is no name for it on another machine. */
function nameIt(db: DatabaseSync, id: string): void {
  const taken = db.prepare("select 1 from runners where name = ? and id <> ? and revoked_at is null").get(hostname(), id);
  db.prepare("update runners set name = ? where id = ? and name = 'here'").run(taken ? `${hostname()} ${id.slice(0, 4)}` : hostname(), id);
}

function pack(db: DatabaseSync, dataDir: string, config: string): void {
  db.exec("create table packed_files (path text not null, kind text not null, mode integer not null, data blob)"); // kind: directory, file, more of the file before, link
  const add = db.prepare("insert into packed_files (path, kind, mode, data) values (?, ?, ?, ?)");
  const piece = Buffer.alloc(PIECE);
  const take = (path: string): void => {
    const from = join(dataDir, path);
    const stats = lstatSync(from, { throwIfNoEntry: false });
    if (!stats) return;
    const mode = stats.mode & 0o777;
    if (stats.isSymbolicLink()) add.run(path, "link", mode, Buffer.from(readlinkSync(from)));
    else if (stats.isDirectory()) {
      add.run(path, "directory", mode, null);
      for (const name of readdirSync(from)) take(join(path, name));
    } else if (stats.isFile()) {
      const file = openSync(from, "r");
      try {
        let kind = "file";
        for (let length; (length = readSync(file, piece, 0, PIECE, null)) > 0 || kind === "file"; kind = "more") add.run(path, kind, mode, piece.subarray(0, length));
      } finally {
        closeSync(file);
      }
    }
  };
  GOES.forEach(take);
  add.run(CONFIG, "file", 0o600, Buffer.from(config));
}

/** Puts the files where the database came to, and returns the `config.toml` that was among them. */
function unpack(db: DatabaseSync, target: string): string {
  let config = "";
  const later: Array<() => void> = [];
  for (const { path, kind, mode, data } of db.prepare("select path, kind, mode, data from packed_files order by rowid").iterate() as Iterable<{ path: string; kind: string; mode: number; data: Uint8Array | null }>) {
    if (path === CONFIG) {
      config = Buffer.from(data!).toString("utf8");
      continue;
    }
    if (isAbsolute(path) || normalize(path) !== path || !GOES.includes(path.split(sep)[0]!)) throw new Error(`it has a file that belongs somewhere else: ${path}`);
    const to = join(target, path);
    if (kind === "directory") {
      mkdirSync(to, { mode: 0o700 });
      later.push(() => chmodSync(to, mode | 0o700)); // or an import that fails could not clear it away
    } else if (kind === "link") later.unshift(() => symlinkSync(Buffer.from(data!).toString("utf8"), to)); // after all files, so nothing is written through one
    else appendFileSync(to, data ?? "", { mode, flag: kind === "file" ? "wx" : "a" });
  }
  for (const step of later) step();
  return config;
}

/** The runner of a data directory, as far as it matters to a server that comes there. */
const runnerAt = (dataDir: string) =>
  lookInto(dataDir, (db) => {
    const records = new RunnerRecords(db);
    const { id, server } = db.prepare("select id, server from identity").get() as { id: string; server: string | null };
    return { id, server, rev: records.rev, boots: records.boots() };
  });

/**
 * Makes a data directory that of the server in `file`. A runner there that this server knows becomes part of it, with
 * everything it has here. `join` gives the `config.toml` out of the server's, and that of the machine if a runner is there.
 */
export async function importServer({ dataDir, file, join: joinConfig, beforeMove }: Moving & { join: (server: string, runner: boolean) => string }): Promise<{ finished: boolean; runner: string | null; aside: string | null }> {
  const begun = existsSync(join(dataDir, INCOMING));
  if (!begun && isServerHome(dataDir)) throw new Error(`there is a server in ${dataDir} already; name another directory with TJORCH_HOME`);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const unlock = [lockDirectory(dataDir, SERVER_LOCK)];
  const part = join(dataDir, `${INCOMING}.part`);
  try {
    if (begun) {
      unlock.push(lockDirectory(dataDir, RUNNER_LOCK));
      return { finished: true, runner: null, aside: takeIn(dataDir) };
    }
    rmSync(part, { recursive: true, force: true });
    mkdirSync(part, { mode: 0o700 });
    const path = join(part, DATABASE);
    copyFileSync(file, path);
    chmodSync(path, 0o600);
    checkPacked(path, file);
    const db = openDb(path);
    let runner: string | null;
    try {
      runner = takeRunner(db, dataDir);
      writeFileSync(join(part, CONFIG), joinConfig(unpack(db, part), runner !== null), { mode: 0o600 });
      await beforeMove();
      unlock.push(lockDirectory(dataDir, RUNNER_LOCK));
      if (runner !== null) copyRecords(join(dataDir, RUNNERS), db); // now that nothing is added to them any more
      db.exec("drop table packed_files; vacuum");
    } finally {
      db.close();
    }
    renameSync(part, join(dataDir, INCOMING));
    return { finished: false, runner, aside: takeIn(dataDir) };
  } catch (err) {
    rmSync(part, { recursive: true, force: true });
    throw err;
  } finally {
    for (const free of unlock) free();
  }
}

function checkPacked(path: string, file: string): void {
  let problem: string | null;
  const db = new DatabaseSync(path);
  try {
    problem = whyUnreadable(db);
    if (!problem && !db.prepare("select 1 from sqlite_master where name = 'packed_files'").get()) problem = "`tjorch server export` has not made it. If it is a copy of a database, docs/operation.md says how to bring it back";
    const damage = problem ? "ok" : Object.values(db.prepare("pragma quick_check(1)").get()!)[0];
    if (damage !== "ok") problem = `it is damaged (${String(damage)})`;
  } catch (err) {
    problem = (err as Error).message;
  } finally {
    db.close();
  }
  if (problem) throw new Error(`${file} cannot be used: ${problem}`);
}

/** Makes the runner of this directory part of the server that comes here. Returns its name, or null if there is none. */
function takeRunner(db: DatabaseSync, dataDir: string): string | null {
  const runner = runnerAt(dataDir);
  if (!runner) return null;
  const known = db.prepare("select name, rev, boot from runners where id = ?").get(runner.id) as { name: string; rev: number; boot: string | null } | undefined;
  if (!known) {
    if (runner.server === null && runner.rev === 0) return null;
    throw new Error(`${dataDir} belongs to a runner of ${runner.server ?? "another server"}, which the server in this file does not know; name another directory with TJORCH_HOME`);
  }
  if (isBehind(runner, known.rev, known.boot)) throw new Error(`the runner in ${dataDir} lacks records the server has of it; pair it with the server once more, with the command that \`tjorch runner invite --replaces ${known.name}\` prints there, then export that again`);
  db.prepare("insert into meta (key, value) values ('runner', ?) on conflict (key) do update set value = excluded.value").run(runner.id);
  db.prepare("update runners set key = null, paired_at = null, revoked_at = null where id = ?").run(runner.id);
  return known.name;
}

/** Can be done again if it was cut off. Returns where to that went which was in the way. */
function takeIn(dataDir: string): string | null {
  const incoming = join(dataDir, INCOMING);
  const aside = join(dataDir, `${REPLACED}${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`);
  const clear = (name: string) => {
    if (!existsSync(join(dataDir, name))) return;
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    renameSync(join(dataDir, name), join(aside, name));
  };
  for (const name of [MOVED, ...filesOf(RUNNERS), LOGIN_FILE]) clear(name);
  for (const name of readdirSync(incoming)) {
    for (const old of name === DATABASE ? filesOf(name) : [name]) clear(old); // SQLite would take a `-wal` that is there for one of the new database
    renameSync(join(incoming, name), join(dataDir, name));
  }
  rmdirSync(incoming);
  return existsSync(aside) ? aside : null;
}
