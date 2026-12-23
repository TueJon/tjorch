import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CommandError, databaseFails, person, service, TJORCH, untilStored, within, type Accounts, type Automations, type Checks, type Engine } from "@tjorch/core";
import { PLUGIN_API_VERSION, type Actor, type LoginProvider, type OfferedPlugin, type PersonCommands, type PluginApi, type PluginPart, type PluginState, type ReferenceGroup, type Task, type TaskEvent, type TjorchPlugin } from "@tjorch/plugin-api";
import { adapterOf, checkAgent, type AgentConfig } from "@tjorch/runner";
import type { Authentication } from "./identity.js";
import type { PluginHttp } from "./plugin-http.js";
import { copyFolder, digestOf, foldersIn, MANIFEST, missing, NAME, readManifest, removeFolder } from "./manifest.js";

/** The task commands a plugin gets, all done in the name of `by`. */
const commands = (engine: Engine, agents: Record<string, AgentConfig>, by: Actor): PersonCommands => {
  // Whoever acts for a person sees what that person sees.
  const task = (id: number) => (engine.spaces.require(by, "tasks", id), id);
  const decision = (id: number) => (engine.spaces.require(by, "decisions", id), id);
  /** Takes a change back that gives a task to an agent nobody configured. */
  const known = (change: () => Task) => engine.tx(() => {
    const changed = change();
    checkAgent(agents, changed.agent, changed.model);
    return changed;
  });
  return {
    create: (input) => known(() => engine.createTask(input, by)),
    get: (id) => engine.getTask(task(id)),
    list: (filter) => engine.listTasks(filter).filter((t) => engine.spaces.sees(by, t.space)),
    wait: (id) => engine.activeWait(task(id)),
    decision: (id) => engine.getDecision(decision(id)),
    message: (id, text, options) => engine.message(task(id), text, by, options),
    answer: (items, options) => (items.forEach((item) => decision(item.decision)), engine.decisions.answer(items, by, options?.holdSeconds)),
    takeBack: (answers) => (answers.forEach((answer) => decision(answer.decision)), engine.decisions.takeBack(answers, by)),
    releaseAccount: (account) => engine.holds.release(account, by),
    reviseDecision: (id, patch) => engine.decisions.revise(decision(id), patch, by),
    resume: (id) => engine.resume(task(id), by),
    assign: (id, to) => known(() => engine.assign(task(id), to, by)),
    restart: (id) => engine.restart(task(id), by),
    stop: (id) => engine.stop(task(id), by),
    reopen: (id, instructions) => engine.reopen(task(id), instructions, by),
    setUrgent: (id, urgent) => engine.setUrgent(task(id), urgent, by),
    close: (id, reason, children) => engine.close(task(id), reason, by, children),
    link: (id, reference) => engine.references.link(task(id), reference, by),
    updateReference: (reference, spaces) => {
      if (spaces !== "*" && !Array.isArray(spaces)) throw new CommandError("invalid_input", 'updateReference() needs the spaces that may know this, a list of ids or "*" for all');
      return engine.references.update(reference, by, spaces);
    },
  };
};

/** Where the plugins have their own directories, within the data directory. */
export const PLUGIN_DATA = "plugin-data";

/** How often an event is delivered to a plugin that fails on it. */
const MAX_TRIES = 5;

/** What a plugin needs of the server, and what the server needs to load it. */
export interface PluginsOptions {
  engine: Engine;
  checks: Checks;
  automations: Automations;
  accounts: Accounts;
  authentication: Authentication;
  http: PluginHttp;
  /** The first of `publicUrls`. */
  publicUrl: string | null;
  /** The configured agents, for plugins to add to. */
  agents: Record<string, AgentConfig>;
  /** Named in config.toml: package names, or paths relative to the data directory. */
  specifiers: string[];
  dataDir: string;
  config: Record<string, Record<string, unknown>>;
  log: (message: string) => void;
  /** How long to wait before delivering again to a plugin that failed. Default 15 s. */
  retryMs?: number;
  /** A handler that takes longer has failed. Default 60 s. */
  handlerTimeoutMs?: number;
  /** A plugin that takes longer to start is switched off. Default 20 s. */
  startTimeoutMs?: number;
}

/** What can be said of a plugin without running it; `problem` is why it cannot run. */
export interface Described extends Omit<PluginState, "page" | "running" | "note"> {
  /** The folder, or the module if it has none; what the stack of its errors names. */
  place: string;
  /** The module that is loaded. */
  main: string;
}

/** A plugin of the server, running or switched off. */
interface Loaded extends Described, Pick<PluginState, "running" | "note"> {
  pump?: () => Promise<void>;
  /** Takes back everything it added. */
  stop?: () => Promise<void>;
}

const said = (err: unknown) => String((err as Error | undefined)?.message ?? err);

/** The plugin whose code runs. Timers, sockets and promises it starts carry it on, so what goes wrong in them can be laid at its door. */
const acting = new AsyncLocalStorage<Loaded>();

/**
 * The plugins of the server. Whatever goes wrong with one switches that one off, with a reason, and stops
 * nothing else: not the server, not a task, not another plugin.
 *
 * Plugins that were added run from a copy in the data directory, made the moment the operator allowed them.
 * What changes in the folder they came from is another version, and is offered again.
 */
export class Plugins {
  private plugins: Loaded[] = [];
  private readonly retries = new Set<NodeJS.Timeout>();
  private closed = false;
  private imports = 0;
  /** Adding, removing and checking happen one after another. */
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: PluginsOptions) {}

  /** The plugins that run. */
  get names(): string[] {
    return this.plugins.filter((p) => p.running).map((p) => p.id);
  }

  start(): Promise<void> {
    return this.next(async () => {
      for (const specifier of this.options.specifiers) await this.load(this.named(specifier));
      for (const row of this.options.engine.all("select id from plugins order by allowed_at")) await this.load(await this.added(row.id as string));
      this.options.engine.onEvent(() => this.pump());
    });
  }

  list(): PluginState[] {
    return this.plugins.map(({ id, title, version, provides, source, origin, running, problem, note }) => ({ id, title, version, provides, source, origin, running, page: this.options.http.hasPage(id), problem, note }));
  }

  /** What is in a folder. Runs none of it. */
  async inspect(source: string): Promise<OfferedPlugin> {
    const folder = findFolder(source, this.options.dataDir);
    try {
      const manifest = readManifest(folder);
      const row = this.options.engine.one("select version, digest from plugins where id = ?", manifest.id);
      const same = row && row.digest === (await digestOf(folder));
      return { source, manifest, problem: missing(manifest, this.options.config[manifest.id]), added: row && !same ? (row.version as string) : null };
    } catch (err) {
      return { source, manifest: null, problem: said(err), added: null };
    }
  }

  /** The plugins the docks of this machine bring along, without those that were added as they are. */
  async offered(): Promise<OfferedPlugin[]> {
    const places = new Set(this.options.engine.docks.list().map((dock) => dock.directory));
    const folders = [...places].flatMap((place) => foldersIn(join(place, "tjorch-plugins")));
    const found = await Promise.all(folders.map((folder) => this.inspect(folder)));
    const known = new Set(this.plugins.map((p) => p.id));
    return found.filter((o) => !o.manifest || o.added !== null || !known.has(o.manifest.id));
  }

  /** Allows a plugin as its folder is now, and starts it. A version that was allowed before is replaced. */
  add(source: string, by: Actor): Promise<void> {
    return this.next(async () => {
      const { engine, dataDir } = this.options;
      const folder = findFolder(source, dataDir);
      const manifest = this.input(() => readManifest(folder));
      const { id, version } = manifest;
      const before = this.plugins.find((p) => p.id === id);
      if (before?.origin === "config") throw new CommandError("invalid_state", `config.toml names a plugin "${id}" already`);
      const old = this.folderOf(id);
      const digest = await copyFolder(folder, join(dataDir, "plugins"), (digest) => folderName(id, version, digest)).catch((err: Error) => {
        throw new CommandError("invalid_input", err.message);
      });
      await this.unload(id);
      // It is unloaded by now.
      await untilStored(`what became of the plugin "${id}" could not be stored`, () => engine.tx(() => {
        engine.run("insert into plugins (id, version, digest, source, allowed_by, allowed_at) values (?, ?, ?, ?, ?, ?) on conflict (id) do update set version = excluded.version, digest = excluded.digest, source = excluded.source, allowed_by = excluded.allowed_by, allowed_at = excluded.allowed_at", id, version, digest, source, by.id, engine.stamp());
        engine.emit(null, null, by, "plugin.added", { plugin: id, version });
      }), this.options.log);
      if (old && old !== this.folderOf(id)) removeFolder(old);
      await this.load(await this.added(id));
    });
  }

  /** `data`: also what it has kept in its own directory, which stays otherwise. That can be said later, too, when the plugin is gone. */
  remove(id: string, data: boolean, by: Actor): Promise<void> {
    return this.next(async () => {
      const { engine } = this.options;
      const folder = this.folderOf(id);
      const own = NAME.test(id) ? this.dataOf(id) : null;
      if (data && own && existsSync(own) && !folder && !this.plugins.some((p) => p.id === id)) return removeFolder(own);
      if (!folder) throw new CommandError("not_found", this.plugins.some((p) => p.id === id) ? `config.toml names the plugin "${id}"; take it out there` : `there is no plugin "${id}"`);
      await this.unload(id);
      // It is unloaded by now.
      await untilStored(`what became of the plugin "${id}" could not be stored`, () => engine.tx(() => {
        engine.run("delete from plugins where id = ?", id);
        engine.run("delete from plugin_cursors where plugin = ?", id); // added again, it hears what happens from then on
        engine.emit(null, null, by, "plugin.removed", { plugin: id });
      }), this.options.log);
      removeFolder(folder);
      if (data) removeFolder(own!);
      else if (readdirSync(own!).length === 0) removeFolder(own!); // it has kept nothing
    });
  }

  /** Starts again what is switched off: one plugin, or all of them. */
  check(id?: string): Promise<void> {
    return this.next(async () => {
      if (id !== undefined && !this.plugins.some((p) => p.id === id)) throw new CommandError("not_found", `there is no plugin "${id}"`);
      for (const plugin of this.plugins.filter((p) => !p.running && (id === undefined || p.id === id))) {
        await this.unload(plugin.id);
        await this.load(plugin.origin === "added" ? await this.added(plugin.id) : this.named(plugin.source));
      }
    });
  }

  /** Switches off the plugin an error that nobody caught came from. False if it was none. */
  blame(err: unknown): boolean {
    const stack = err instanceof Error ? (err.stack ?? "") : "";
    const named = (place: string) => ["/", ":", "?"].some((end) => stack.includes(pathToFileURL(place).href + end));
    const plugin = acting.getStore() ?? this.plugins.find((p) => p.place !== "" && named(p.place));
    const reason = `it failed where nobody could catch it: ${said(err)}`;
    if (plugin?.running) void this.off(plugin, reason);
    else if (plugin) plugin.problem ??= reason; // it is still starting, or off already
    return plugin !== undefined;
  }

  /** Resolves when every plugin has caught up with the events committed so far. */
  async idle(): Promise<void> {
    await this.work;
    await Promise.all(this.plugins.map((p) => p.pump?.()));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.retries.forEach(clearTimeout);
    await Promise.all(this.plugins.map((p) => p.stop?.()));
  }

  private pump(): void {
    for (const plugin of this.plugins) void plugin.pump?.();
  }

  private next<T>(work: () => Promise<T>): Promise<T> {
    const result = this.work.then(work);
    this.work = result.catch(() => {});
    return result;
  }

  private input<T>(read: () => T): T {
    try {
      return read();
    } catch (err) {
      throw new CommandError("invalid_input", said(err));
    }
  }

  /** The folder of a plugin that was added. */
  private folderOf(id: string): string | null {
    const row = this.options.engine.one("select * from plugins where id = ?", id);
    return row ? placeOf(row, this.options.dataDir) : null;
  }

  /** What a plugin has of its own. It has nothing to do with the version that runs. */
  private dataOf(id: string): string {
    return join(this.options.dataDir, PLUGIN_DATA, id);
  }

  private named(specifier: string): Loaded {
    return { ...namedPlugin(specifier, this.options.dataDir, this.options.config), running: false, note: null };
  }

  private async added(id: string): Promise<Loaded> {
    const row = this.options.engine.one("select * from plugins where id = ?", id)!;
    return { ...(await addedPlugin(row, this.options.dataDir, this.options.config)), running: false, note: null };
  }

  /** Runs a plugin, or notes why it does not. */
  private async load(plugin: Loaded): Promise<void> {
    if (this.plugins.some((p) => p.id === plugin.id)) plugin.problem = `another plugin is named "${plugin.id}"`;
    this.plugins.push(plugin);
    try {
      if (plugin.problem) throw new Error(plugin.problem);
      await this.run(plugin);
      if (plugin.problem) throw new Error(plugin.problem); // it broke while it was starting
      plugin.running = true;
      void plugin.pump!();
    } catch (err) {
      await this.off(plugin, said(err));
    }
  }

  private async off(plugin: Loaded, reason: string): Promise<void> {
    const { engine, log } = this.options;
    plugin.running = false;
    plugin.problem = reason;
    log(`the plugin "${plugin.id}" is switched off: ${reason}`);
    await untilStored(`that the plugin "${plugin.id}" is off could not be stored`, () => engine.tx(() => engine.emit(null, null, TJORCH, "plugin.off", { plugin: plugin.id, reason })), log);
    await plugin.stop?.();
  }

  private async unload(id: string): Promise<void> {
    const plugin = this.plugins.find((p) => p.id === id);
    this.plugins = this.plugins.filter((p) => p !== plugin);
    if (plugin) plugin.running = false;
    await plugin?.stop?.();
  }

  private async run(plugin: Loaded): Promise<void> {
    const { engine, authentication, agents, log, startTimeoutMs = 20_000 } = this.options;
    // Node keeps what it has imported, also what failed. Another address is another try.
    const address = pathToFileURL(plugin.main).href + (this.imports++ ? `?${this.imports}` : "");
    const loaded = ((await within(acting.run(plugin, () => import(address)), startTimeoutMs, "loading it")) as { default?: TjorchPlugin }).default;
    if (!loaded || typeof loaded.register !== "function" || !loaded.name) throw new Error("its module has no default export with a name and register()");
    if (loaded.apiVersion !== PLUGIN_API_VERSION) throw new Error(`it needs plugin API ${loaded.apiVersion}; this tjorch provides ${PLUGIN_API_VERSION}`);
    if (!NAME.test(loaded.name)) throw new Error(`its name must be small letters, digits and hyphens, not "${loaded.name}"`);
    if (plugin.version !== null && loaded.name !== plugin.id) throw new Error(`its module is named "${loaded.name}", its manifest says "${plugin.id}"`);
    if (this.plugins.some((p) => p !== plugin && p.id === loaded.name)) throw new Error(`another plugin is named "${loaded.name}"`);
    const name = (plugin.id = loaded.name);
    const own = this.dataOf(name);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    chmodSync(own, 0o700);

    const undo: Array<() => void | Promise<void>> = [];
    let gone = false;
    let broken: Error | null = null;
    plugin.stop = async () => {
      gone = true;
      plugin.stop = plugin.pump = undefined;
      for (const take of undo.reverse()) await Promise.resolve().then(() => within(Promise.resolve(take()), 5000, "stopping it")).catch((err: Error) => log(`[${name}] ${err.message}`));
    };
    /** Everything a plugin does goes through here: not after it was switched off, and nothing its manifest is silent about. */
    const may = (part?: PluginPart) => {
      if (gone) throw new Error(`the plugin "${name}" is switched off`);
      if (part && plugin.provides && !plugin.provides.includes(part)) throw (broken = new Error(`it uses "${part}", which its manifest does not list under provides`));
    };
    /** The server calls something of the plugin: a mistake in it, also a later one, is the plugin's. */
    const its = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => acting.run(plugin, run, ...args);
    /** The plugin calls something of the server: what that starts is the server's own. */
    const ours = <T extends object>(calls: T): T =>
      Object.fromEntries(Object.entries(calls).map(([key, call]) => [key, typeof call === "function" ? (...args: unknown[]) => acting.exit(() => (call as (...a: unknown[]) => unknown)(...args)) : call !== null && typeof call === "object" && key !== "config" ? ours(call as object) : call])) as T;
    const guarded = (c: PersonCommands) => Object.fromEntries(Object.entries(c).map(([key, run]) => [key, (...args: unknown[]) => (may(), (run as (...a: unknown[]) => unknown)(...args))])) as unknown as PersonCommands;
    const asIts = (login: LoginProvider): LoginProvider => ({ title: login.title, start: its((r) => login.start(r)), finish: its((r) => login.finish(r)), end: login.end && its((r) => login.end!(r)), notify: login.notify && its((r) => login.notify!(r)) });
    /** Only the plugin config.toml names logs people in. */
    const asLogin = (register: () => () => void) => {
      may("login");
      if (authentication.active === name) undo.push(register());
      else plugin.note = `nobody logs in with it: config.toml says login = "${authentication.active}"`;
    };

    const self = service(name);
    const handlers: Array<(event: TaskEvent) => void | Promise<void>> = [];
    const api: PluginApi = ours<PluginApi>({
      onEvent: (handler) => (may("events"), void handlers.push(its(handler))),
      onStop: (handler) => (may(), void undo.push(its(handler))),
      config: this.options.config[name] ?? {},
      dataDir: own,
      publicUrl: this.options.publicUrl,
      log: (message) => log(`[${name}] ${message}`),
      once: (key, commands) => {
        may();
        const refuse = () => {
          throw new Error(`once("${key}") takes a function that waits for nothing: what comes after an await would no longer be part of it. Fetch what you need before`);
        };
        if (commands.constructor.name === "AsyncFunction") refuse();
        return engine.once(self, key, "plugin", () => {
          const result = its(commands)();
          if (!(result instanceof Promise)) return result;
          result.catch(() => {}); // what was done is taken back; how the rest ends is of no interest
          return refuse();
        });
      },
      checks: {
        register: (check, provider) => (may("checks"), void undo.push(this.options.checks.register(`${name}:${check}`, {
          intervalSeconds: provider.intervalSeconds,
          spaces: typeof provider.spaces === "function" ? its(provider.spaces) : provider.spaces,
          validate: provider.validate && its((args) => provider.validate!(args)),
          poll: its((args) => provider.poll(args)),
        }))),
        signal: (check, args, result) => (may("checks"), this.options.checks.signal(`${name}:${check}`, args, result)),
      },
      automations: {
        event: (event, about) => (may("automations"), void this.options.automations.raise(`${name}:${event}`, about)),
        listeners: () => (may("automations"), this.options.automations.listeners(name)),
      },
      references: {
        list: (kind, { state, finished } = {}) => {
          may();
          const all: ReferenceGroup[] = [];
          for (let cursor: string | undefined; ; ) {
            const { items, next } = engine.references.groups({ kind, state, finished }, { cursor, limit: 200 });
            all.push(...items);
            if (next === null) return all;
            cursor = next;
          }
        },
      },
      http: {
        register: (answer) => (may("http"), void undo.push(this.options.http.register(name, its(answer)))),
        webhook: (path, answer) => (may("http"), void undo.push(this.options.http.webhook(name, path, its(answer)))),
      },
      accounts: { register: (choose) => (may("accounts"), void undo.push(this.options.accounts.register(its(choose)))) },
      agents: {
        register: (agentName, { adapter, command, args, terminalArgs, permissions, model, accounts, sharedSessions, env, login, loginCheck, listModels }) => {
          may("agents");
          const agent: AgentConfig = { adapter, command, args, terminalArgs, permissions, model, accounts, sharedSessions, env, login, loginCheck, listModels };
          if (!command || !adapterOf(agent)) throw new Error(`its agent "${agentName}" has no command or an adapter tjorch does not know`);
          const problem = this.options.accounts.problem(agent);
          if (problem) throw new Error(`its agent "${agentName}": ${problem}`);
          if (agents[agentName]) return void (plugin.note = `there is an agent "${agentName}" already, which stays`);
          agents[agentName] = agent;
          undo.push(() => void delete agents[agentName]);
        },
      },
      tasks: guarded(commands(engine, this.options.agents, self)),
      as: (id) => ours(guarded(commands(engine, this.options.agents, person(id)))),
      identity: { register: (authenticate) => asLogin(() => authentication.register(its(authenticate))) },
      login: { register: (login) => asLogin(() => authentication.setProvider(asIts(login))) },
    });
    await within(Promise.resolve(its(() => loaded.register(api))()), startTimeoutMs, "starting it");
    if (broken) throw broken; // it may have caught that itself
    plugin.pump = this.deliverTo(name, handlers, () => gone);
  }

  /**
   * One pump per plugin: strictly in order, one event at a time, the cursor moves only when an event is
   * dealt with. An event the plugin cannot handle is tried again a few times and then set aside, for a
   * person to see; it must not keep every later one from the plugin.
   */
  private deliverTo(name: string, handlers: Array<(event: TaskEvent) => void | Promise<void>>, gone: () => boolean): () => Promise<void> {
    const { engine, log } = this.options;
    if (engine.pluginCursor(name) === null) engine.setPluginCursor(name, engine.lastEventId()); // a new plugin hears what happens from now on
    let failures = 0;
    let chain = Promise.resolve();
    const deliver = async () => {
      while (!gone()) {
        const batch = engine.events({ after: engine.pluginCursor(name) ?? 0, limit: 100 });
        if (!batch.length) return;
        for (const event of batch) {
          try {
            for (const handler of handlers) await within(Promise.resolve(handler(event)), this.options.handlerTimeoutMs ?? 60_000, "the event handler");
          } catch (err) {
            if (gone()) return;
            if (databaseFails(err)) return retry(); // not the plugin's fault, and it passes
            const reason = `${event.kind}, event ${event.id}: ${said(err)}`;
            if (++failures < MAX_TRIES) {
              log(`[${name}] failed on ${reason}. It will be delivered again.`);
              return retry();
            }
            log(`[${name}] failed ${failures} times on ${reason}. The event is set aside.`);
            // The plugin itself is not told about its own failure, or it would fail on that as well.
            if (event.kind !== "plugin.failed") engine.tx(() => engine.emit(event.taskId, null, TJORCH, "plugin.failed", { plugin: name, eventId: event.id, error: String(err) }));
          }
          if (gone()) return;
          failures = 0;
          await untilStored(`[${name}] what it has dealt with could not be stored`, () => void (gone() || engine.setPluginCursor(name, event.id)), log);
        }
      }
    };
    const retry = () => {
      if (this.closed || gone()) return;
      const timer = setTimeout(() => (this.retries.delete(timer), void pump()), this.options.retryMs ?? 15_000);
      timer.unref();
      this.retries.add(timer);
    };
    // The database may not answer for a moment; that is no reason to stop the server or the plugin.
    const pump = () => (chain = chain.then(deliver).catch((err: Error) => (log(`[${name}] events could not be read: ${err.message}`), retry())));
    return pump;
  }
}

/** The folder a source means, or a module: a path, or a package installed beside the server or in the data directory. */
function findFolder(source: string, dataDir: string): string {
  const places = isPath(source) ? [resolve(dataDir, source)] : [join(dataDir, "x.js"), fileURLToPath(import.meta.url)].flatMap((from) => createRequire(from).resolve.paths(source) ?? []).map((dir) => join(dir, source));
  const folder = places.find((place) => existsSync(place));
  if (!folder) throw new CommandError("not_found", isPath(source) ? `there is no folder ${places[0]}` : `there is no package "${source}" in ${join(dataDir, "node_modules")}; install it there, or give the path of the folder`);
  return realpathSync(folder);
}

type Settings = Record<string, Record<string, unknown>>;

/** A plugin that config.toml names. A module without a manifest will do there. */
export function namedPlugin(specifier: string, dataDir: string, settings: Settings): Described {
  const plugin: Described = { id: specifier, title: null, version: null, provides: null, source: specifier, origin: "config", problem: null, place: "", main: "" };
  try {
    const place = findFolder(specifier, dataDir);
    if (!statSync(place).isDirectory()) return { ...plugin, place, main: place };
    if (existsSync(join(place, MANIFEST))) return described(plugin, place, settings);
    return { ...plugin, place, main: createRequire(join(place, "x.js")).resolve(place) };
  } catch (err) {
    return { ...plugin, problem: said(err) };
  }
}

/** A plugin that was added, from its row in the database. */
export async function addedPlugin(row: Record<string, unknown>, dataDir: string, settings: Settings): Promise<Described> {
  const place = placeOf(row, dataDir);
  const plugin: Described = { id: row.id as string, title: null, version: row.version as string, provides: null, source: row.source as string, origin: "added", problem: null, place, main: "" };
  try {
    if ((await digestOf(place)) !== row.digest) throw new Error("its files are not the ones you allowed; add it again");
    return described(plugin, place, settings);
  } catch (err) {
    return { ...plugin, problem: said(err) };
  }
}

function described(plugin: Described, place: string, settings: Settings): Described {
  const manifest = readManifest(place);
  const { id, version, title = null, provides, main } = manifest;
  return { ...plugin, id, version, title, provides, place, main: join(place, main), problem: missing(manifest, settings[id]) };
}

const isPath = (source: string) => source.startsWith(".") || isAbsolute(source);
const placeOf = ({ id, version, digest }: Record<string, unknown>, dataDir: string) => join(dataDir, "plugins", folderName(id as string, version as string, digest as string));
const folderName = (id: string, version: string, digest: string) => `${id}@${version}-${digest.slice(0, 16)}`;
