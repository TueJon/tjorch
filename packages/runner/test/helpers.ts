import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatcher, type DispatcherOptions, type Engine, type Entry } from "@tjorch/core";
import { Checkouts, Here, turnOutputFile, type HereOptions } from "../src/index.js";

export type Together = Omit<DispatcherOptions, "services"> & Omit<HereOptions, "docks" | "checkouts" | "accountEnv" | "url">;

/** A dispatcher and the runner whose agents it starts, as the server puts them together. */
export const dispatcherOf = (engine: Engine, options: Together): Dispatcher =>
  new Dispatcher(engine, {
    ...options,
    services: new Here(engine, { ...options, docks: engine.docks, checkouts: new Checkouts(engine, join(options.dataDir, "worktrees")), accountEnv: (account) => options.accounts.env(account), url: () => "http://127.0.0.1:0" }),
  });

/** What is stored of the output of a turn. */
export const readEntries = (dataDir: string, turnId: number): Entry[] => {
  const file = turnOutputFile(dataDir, turnId);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry) : [];
};
