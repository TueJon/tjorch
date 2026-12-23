// What the server stores: files as they arrive and go, how much there is, what it does when it gets tight, and what it says about it.
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TjorchClient, type Attachment } from "@tjorch/client";
import { person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

/** The disk in GB, as the server sees it. */
const disk = vi.hoisted(() => ({ size: 1000, free: 900 }));
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ blocks: disk.size * 1e6, bfree: disk.free * 1e6, bavail: disk.free * 1e6, bsize: 1000 }) }));

const jo = person("jo");
let server: Running | undefined;
afterEach(async () => {
  vi.useRealTimers();
  Object.assign(disk, { size: 1000, free: 900 });
  await server?.close();
  server = undefined;
});

async function until(check: () => unknown, what: string) {
  for (const end = Date.now() + 10_000; !(await check()); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A server that starts no agents. */
async function start(options: Partial<ServeOptions> = {}) {
  const home = options.dataDir ?? mkdtempSync(join(tmpdir(), "tjorch-storage-"));
  const logs: string[] = [];
  server = await serve({ dataDir: home, port: 0, person: "jo", holdSeconds: 0, docks: directoryDocks({ first: home }), maxParallel: 0, agents: { a: { command: "true" } }, tickMs: 20, log: (m) => logs.push(m), ...options });
  const { engine } = server;
  const api = new TjorchClient({ url: server.url, token: server.operatorToken });
  return { home, logs, engine, api, create: (goal: string) => engine.createTask({ goal, agent: "a", writes: [] }, jo) };
}

describe("attachments on the disk", () => {
  it("are one file on the disk if they are equal, which is there until the last of them has gone", async () => {
    const { api, engine, create } = await start();
    const [one, other] = [create("one"), create("other")];
    const data = new Blob(["the same"]);
    const attach = async (task: number, name: string) => (await api.attach(task, { name, data })).attachment;
    const [first, second] = [await attach(one.id, "a.txt"), await attach(other.id, "b.txt")];
    const of = (a: Attachment) => statSync(engine.attachments.path(a));
    expect(of(first)).toMatchObject({ ino: of(second).ino, nlink: 2 });
    expect(of(first).mode & 0o777).toBe(0o400);
    expect(engine.attachments.bytes()).toBe(8);
    engine.close(one.id, null, jo);
    engine.run("update tasks set finished_at = '2020-01-01T00:00:00.000Z' where id = ?", one.id);
    engine.attachments.forget(30);
    expect([engine.attachments.exists(first), engine.attachments.bytes()]).toEqual([false, 8]);
    expect(await (await api.attachment(second.id)).text()).toBe("the same");
    // One that somebody has written into is not taken for a new one.
    chmodSync(engine.attachments.path(second), 0o600);
    writeFileSync(engine.attachments.path(second), "changed!");
    const third = await attach(other.id, "c.txt");
    expect(readFileSync(engine.attachments.path(third), "utf8")).toBe("the same");
    await api.attach(other.id, { name: "d.txt", data }, { requestKey: "k" });
    await api.attach(other.id, { name: "d.txt", data }, { requestKey: "k" });
    expect(engine.attachments.of(other.id).map((a) => a.name)).toEqual(["b.txt", "c.txt", "d.txt"]);
  });

  it("leave nothing behind if they do not arrive as a whole, are too large or are refused", async () => {
    const { api, engine, home, create } = await start();
    const task = create("t").id;
    const waiting = join(home, "attachments", "incoming");
    const [host, port] = new URL(server!.url).host.split(":");
    const cut = request({ host, port, path: `/api/v1/tasks/${task}/attachments?name=a`, method: "POST", headers: { authorization: `Bearer ${server!.operatorToken}`, "idempotency-key": "cut", "content-length": 1000 } });
    cut.on("error", () => {});
    cut.write("only the beginning");
    await until(() => existsSync(waiting) && readdirSync(waiting).length === 1, "the beginning of the file");
    cut.destroy();
    await until(() => readdirSync(waiting).length === 0, "the end of it");
    await expect(api.attach(task, { name: "large.bin", data: new Blob([new Uint8Array(25_000_001)]) })).rejects.toThrow(/larger than 25 MB/);
    await expect(api.attach(999, { name: "a", data: new Blob(["x"]) })).rejects.toMatchObject({ status: 404 });
    await until(() => readdirSync(waiting).length === 0, "nothing left behind");
    expect(engine.attachments.of(task)).toEqual([]);
    // What a server that was killed had begun is gone with the next start, and a file that is lost is not counted.
    writeFileSync(join(waiting, "half"), "x");
    const { attachment } = await api.attach(task, { name: "a", data: new Blob(["x"]) });
    rmSync(engine.attachments.path(attachment));
    expect(engine.attachments.bytes()).toBe(1);
    await server!.close();
    const again = await start({ dataDir: home });
    expect([existsSync(waiting), again.engine.attachments.bytes()]).toEqual([false, 0]);
    await expect(again.api.attachment(attachment.id)).rejects.toThrow(/is gone/);
  });
});
