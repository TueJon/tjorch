import type { Engine, Pairing } from "@tjorch/core";
import type { Backups } from "./backups.js";
import type { Memory } from "./memory.js";
import type { Storage } from "./storage.js";

/** What monitoring asks for, in the text format of Prometheus. Numbers only: no title, no person and no space. */
export function metrics({ engine, pairing, storage, memory, backups, activeTurns, ready }: { engine: Engine; pairing: Pairing; storage: Storage; memory: Memory; backups: Backups; activeTurns: number; ready: boolean }): string {
  const { database, attachments, copies, limit, disk } = storage.use();
  const { usedMb, limitMb } = memory.use;
  const states = new Map(engine.all("select state, count(*) n from tasks where finished_at is null group by state").map((row) => [row.state, row.n]));
  const runners = pairing.list().filter(({ revokedAt }) => revokedAt === null);
  const mb = 1024 * 1024;
  const { latest } = backups;
  const lines: Array<[name: string, help: string, values: Array<[labels: string, value: number | null]>]> = [
    ["ready", "1 if turns can be started and their results be stored, as /health says", [["", ready ? 1 : 0]]],
    ["storage_bytes", "What the server stores; database_free is the part of the database's file that is free, which is used again and does not count for the limit", [['{kind="database"}', database.bytes - database.free], ['{kind="database_free"}', database.free], ['{kind="attachments"}', attachments], ['{kind="copies"}', copies]]],
    ["storage_limit_bytes", "maxStorageGb, for database, attachments and copies together", [["", limit]]],
    ["disk_bytes", "Size of the disk with the data directory", [["", disk.bytes]]],
    ["disk_free_bytes", "What is free on that disk", [["", disk.free]]],
    ["memory_bytes", "Memory of the server and what it has started, without the kernel's cache of files", [["", usedMb * mb]]],
    ["memory_limit_bytes", "Limit of its container or service", [["", limitMb === null ? null : limitMb * mb]]],
    ["copy_age_seconds", "Age of the latest daily copy of the database", [["", latest === null ? null : Math.round((Date.now() - Date.parse(latest)) / 1000)]]],
    ["turns_running", "Turns running now", [["", activeTurns]]],
    ["runners", "Machines with agents, by whether they are connected", ["true", "false"].map((connected) => [`{connected="${connected}"}`, runners.filter((runner) => String(runner.connected) === connected).length])],
    ["tasks", "Unfinished tasks by state", ["queued", "running", "waiting"].map((state) => [`{state="${state}"}`, Number(states.get(state) ?? 0)])],
  ];
  return lines
    .map(([name, help, values]) => [name, help, values.filter(([, value]) => value !== null)] as const)
    .filter(([, , values]) => values.length)
    .map(([name, help, values]) => `# HELP tjorch_${name} ${help}\n# TYPE tjorch_${name} gauge\n${values.map(([labels, value]) => `tjorch_${name}${labels} ${value}\n`).join("")}`)
    .join("");
}
