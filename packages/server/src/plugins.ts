import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { within, type Checks, type Engine } from "@tjorch/core";
import { PLUGIN_API_VERSION, type PluginApi, type TaskEvent, type TjorchPlugin, type WorkspaceProvider } from "@tjorch/plugin-api";

export interface PluginHost {
  names: string[];
  /** Workspace providers the plugins registered. */
  providers: WorkspaceProvider[];
  /** Resolves when every plugin has caught up with the events committed so far. */
  idle(): Promise<void>;
  close(): void;
}

/** How often an event is delivered to a plugin that fails on it. */
const MAX_TRIES = 5;

/**
 * Loads the configured plugins and feeds each one the event log from its own cursor. One plugin
 * failing never affects tasks or other plugins: its cursor simply stays where it is.
 */
export async function loadPlugins(options: {
  engine: Engine;
  checks: Checks;
  specifiers: string[];
  baseDir: string;
  config: Record<string, Record<string, unknown>>;
  log: (message: string) => void;
  /** How long to wait before delivering again to a plugin that failed. Default 15 s. */
  retryMs?: number;
  /** A handler that takes longer has failed. Default 60 s. */
  handlerTimeoutMs?: number;
}): Promise<PluginHost> {
  const { engine, log } = options;
  const pumps: Array<() => Promise<void>> = [];
  const retries = new Set<NodeJS.Timeout>();
  let closed = false;
  const names: string[] = [];
  const providers: WorkspaceProvider[] = [];

  for (const specifier of options.specifiers) {
    const target = specifier.startsWith(".") || isAbsolute(specifier) ? pathToFileURL(resolve(options.baseDir, specifier)).href : specifier;
    const plugin = ((await import(target)) as { default?: TjorchPlugin }).default;
    if (!plugin || typeof plugin.register !== "function" || !plugin.name) throw new Error(`plugin "${specifier}" has no default export with a name and register()`);
    if (plugin.apiVersion !== PLUGIN_API_VERSION) throw new Error(`plugin "${plugin.name}" needs plugin API ${plugin.apiVersion}; this tjorch provides ${PLUGIN_API_VERSION}`);
    if (names.includes(plugin.name)) throw new Error(`two plugins are named "${plugin.name}"`);
    names.push(plugin.name);

    const actor = `plugin:${plugin.name}`;
    const handlers: Array<(event: TaskEvent) => void | Promise<void>> = [];
    const api: PluginApi = {
      onEvent: (handler) => void handlers.push(handler),
      config: options.config[plugin.name] ?? {},
      log: (message) => log(`[${plugin.name}] ${message}`),
      once: (key, commands) => engine.once(actor, key, "plugin", commands),
      checks: {
        register: (name, check) => options.checks.register(`${plugin.name}:${name}`, check),
        signal: (name) => options.checks.signal(`${plugin.name}:${name}`),
      },
      workspaces: {
        register: (provider) => {
          if (provider.id === "directory" || providers.some((p) => p.id === provider.id)) throw new Error(`a workspace provider named "${provider.id}" already exists`);
          providers.push(provider);
        },
      },
      tasks: {
        create: (input) => engine.createTask({ ...input, createdBy: actor }),
        get: (id) => engine.getTask(id),
        list: (filter) => engine.listTasks(filter),
        wait: (id) => engine.activeWait(id),
        message: (id, text) => engine.message(id, text, actor),
        answer: (items) => engine.answer(items, actor),
        reviseDecision: (waitId, patch) => engine.reviseDecision(waitId, patch, actor),
        resume: (id) => engine.resume(id, actor),
        stop: (id) => engine.stop(id, actor),
        reopen: (id, instructions) => engine.reopen(id, instructions, actor),
        setUrgent: (id, urgent) => engine.setUrgent(id, urgent, actor),
      },
    };
    await plugin.register(api);

    // One pump per plugin: strictly in order, one event at a time, the cursor moves only when an
    // event is dealt with. An event the plugin cannot handle is tried again a few times and then set
    // aside, for a person to see; it must not keep every later one from the plugin.
    if (engine.pluginCursor(plugin.name) === null) engine.setPluginCursor(plugin.name, engine.lastEventId()); // a new plugin hears what happens from now on
    let failures = 0;
    let chain = Promise.resolve();
    const deliver = async () => {
      for (;;) {
        const batch = engine.events({ after: engine.pluginCursor(plugin.name) ?? 0, limit: 100 });
        if (!batch.length) return;
        for (const event of batch) {
          try {
            for (const handler of handlers) await within(Promise.resolve(handler(event)), options.handlerTimeoutMs ?? 60_000, "the event handler");
          } catch (err) {
            const reason = `${event.kind}, event ${event.id}: ${err instanceof Error ? err.message : err}`;
            if (++failures < MAX_TRIES) {
              log(`[${plugin.name}] failed on ${reason}. It will be delivered again.`);
              return retry();
            }
            log(`[${plugin.name}] failed ${failures} times on ${reason}. The event is set aside.`);
            // The plugin itself is not told about its own failure, or it would fail on that as well.
            if (event.kind !== "plugin.failed") engine.tx(() => engine.emit(event.taskId, null, "tjorch", "plugin.failed", { plugin: plugin.name, eventId: event.id, error: String(err) }));
          }
          failures = 0;
          engine.setPluginCursor(plugin.name, event.id);
        }
      }
    };
    const retry = () => {
      if (closed) return;
      const timer = setTimeout(() => (retries.delete(timer), void pump()), options.retryMs ?? 15_000);
      timer.unref();
      retries.add(timer);
    };
    // The database may not answer for a moment; that is no reason to stop the server or the plugin.
    const pump = () => (chain = chain.then(deliver).catch((err: Error) => (log(`[${plugin.name}] events could not be read: ${err.message}`), retry())));
    pumps.push(pump);
  }

  const pumpAll = () => void pumps.forEach((pump) => pump());
  engine.onEvent(pumpAll);
  pumpAll();
  return {
    names,
    providers,
    idle: () => Promise.all(pumps.map((pump) => pump())).then(() => undefined),
    close: () => {
      closed = true;
      retries.forEach(clearTimeout);
    },
  };
}
