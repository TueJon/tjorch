import { createHash } from "node:crypto";
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, normalize, relative, sep } from "node:path";
import { PLUGIN_API_VERSION, type PluginManifest, type PluginPart } from "@tjorch/plugin-api";

export const MANIFEST = "tjorch-plugin.json";
const PARTS: PluginPart[] = ["events", "checks", "automations", "accounts", "agents", "login", "http"];
/** The id of a plugin; also a part of paths and addresses. */
export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEYS = ["id", "version", "title", "apiVersion", "main", "provides", "needs"];
const MAX_FILES = 5000;

const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string" && v);

/** Reads and checks the manifest of a folder. Whatever it says that tjorch does not understand is refused: somebody meant something by it. */
export function readManifest(folder: string): PluginManifest {
  let value: Record<string, any>;
  try {
    value = JSON.parse(readFileSync(join(folder, MANIFEST), "utf8"));
  } catch (err) {
    throw new Error((err as NodeJS.ErrnoException).code === "ENOENT" ? `there is no ${MANIFEST} in ${folder}` : `${MANIFEST} cannot be read: ${(err as Error).message}`);
  }
  const wrong = (what: string) => new Error(`${MANIFEST}: ${what}`);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw wrong("it must be an object");
  const { id, version, title, apiVersion, main, provides, needs = {} } = value;
  const unknown = [...Object.keys(value).filter((k) => !KEYS.includes(k)), ...Object.keys(needs ?? {}).filter((k) => k !== "programs" && k !== "settings").map((k) => `needs.${k}`)][0];
  if (unknown) throw wrong(`there is no "${unknown}"`);
  if (typeof id !== "string" || !NAME.test(id)) throw wrong("id must be small letters, digits and hyphens");
  if (typeof version !== "string" || !/^\d[\w.+-]{0,39}$/.test(version)) throw wrong('version must be a version like "1.0.0"');
  if (title !== undefined && typeof title !== "string") throw wrong("title must be a text");
  if (apiVersion !== PLUGIN_API_VERSION) throw wrong(`apiVersion is ${apiVersion}; this tjorch provides ${PLUGIN_API_VERSION}`);
  if (typeof main !== "string" || !main || isAbsolute(main) || normalize(main).startsWith("..")) throw wrong("main must be a file in the folder");
  if (!existsSync(join(folder, main))) throw wrong(`there is no file ${main}, which main names`);
  if (!texts(provides) || provides.some((p) => !PARTS.includes(p as PluginPart))) throw wrong(`provides must be a list of ${PARTS.join(", ")}`);
  if (needs === null || typeof needs !== "object" || (needs.programs !== undefined && !texts(needs.programs)) || (needs.settings !== undefined && !texts(needs.settings))) throw wrong("needs must have lists of texts, programs and settings");
  return value as PluginManifest;
}

/** What the plugin needs and this machine does not have, as a sentence, or null. */
export function missing({ id, needs }: PluginManifest, settings: Record<string, unknown> = {}): string | null {
  const program = needs?.programs?.find((name) => !onPath(name));
  if (program) return `it needs the program "${program}", which is not on the PATH of the server`;
  const setting = needs?.settings?.find((name) => settings[name] === undefined);
  return setting ? `it needs the setting "${setting}" in [plugin.${id}] of config.toml, which is read when the server starts` : null;
}

/** Whether a program is on the PATH of this process. */
export const onPath = (name: string): boolean => (process.env.PATH ?? "").split(delimiter).some((dir) => executable(join(dir, name)));

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The folders in a folder that have a manifest. */
export function foldersIn(place: string): string[] {
  try {
    return readdirSync(place).map((name) => join(place, name)).filter((folder) => existsSync(join(folder, MANIFEST))).sort();
  } catch {
    return [];
  }
}

/** One value for all names and contents of a folder. */
export async function digestOf(folder: string): Promise<string> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => !e.isDirectory()).map((e) => ({ path: join(e.parentPath, e.name), plain: e.isFile() })).filter(({ path }) => !skipped(relative(folder, path)));
  if (files.length > MAX_FILES) throw new Error(`the folder has more than ${MAX_FILES} files`);
  const hash = createHash("sha256");
  for (const { path, plain } of files.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const name = relative(folder, path);
    // What a link points to can change without the folder changing.
    if (!plain) throw new Error(`${name} is no plain file; a plugin brings everything it needs in its folder`);
    hash.update(JSON.stringify([name, createHash("sha256").update(await readFile(path)).digest("hex")]));
  }
  return hash.digest("hex");
}

const skipped = (path: string) => path.split(sep)[0] === ".git";

/** Copies a folder into `target` under the name its digest gives it, all or nothing. Returns the digest. */
export async function copyFolder(folder: string, target: string, name: (digest: string) => string): Promise<string> {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  await digestOf(folder); // refuses what must not be copied
  const copy = mkdtempSync(join(target, ".new-"));
  try {
    cpSync(folder, copy, { recursive: true, verbatimSymlinks: true, filter: (path) => !skipped(relative(folder, path)) });
    const digest = await digestOf(copy); // of what will run, whatever happens to the folder meanwhile
    const place = join(target, name(digest));
    if (existsSync(place)) removeFolder(place);
    renameSync(copy, place);
    return digest;
  } catch (err) {
    removeFolder(copy);
    throw err;
  }
}

export const removeFolder = (folder: string) => rmSync(folder, { recursive: true, force: true });
