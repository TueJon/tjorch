import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running } from "../src/index.js";

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const start = async (ui?: string) => (server = await serve({ dataDir: mkdtempSync(join(tmpdir(), "tjorch-ui-home-")), port: 0, person: "jo", docks: directoryDocks({ first: tmpdir() }), agents: {}, log: () => {}, ui }));

/** What a build leaves behind. */
function built(): string {
  const dir = mkdtempSync(join(tmpdir(), "tjorch-ui-"));
  mkdirSync(join(dir, "assets"));
  for (const [name, text] of Object.entries({ "index.html": "<title>mine</title>", "app.webmanifest": "{}", "sw.js": "//", ".env": "SECRET=1", "assets/index-Bx3k9_aQ.js": "run()", "assets/logo.svg": "<svg/>" })) writeFileSync(join(dir, name), text);
  return dir;
}

/** Without the client's own opinion about what a path may look like. */
const status = (path: string) => new Promise<number>((resolve) => request(server!.url, { path }, (res) => (res.resume(), resolve(res.statusCode!))).end());

describe("the web UI", () => {
  it("is the one that comes along, unless a directory is named", async () => {
    await start();
    expect(await (await fetch(server!.url)).text()).toContain("/app.js");
    expect((await fetch(`${server!.url}/app.js`)).headers.get("content-type")).toContain("text/javascript");
    await server!.close();
    await start(built());
    expect(await (await fetch(server!.url)).text()).toBe("<title>mine</title>");
    expect((await fetch(`${server!.url}/app.webmanifest`)).headers.get("content-type")).toBe("application/manifest+json");
    expect((await fetch(`${server!.url}/api/v1/login`)).headers.get("content-type")).toBe("application/json");
  });

  it("is kept by browsers for ever where a name stands for its content, and asked for again everywhere else", async () => {
    const dir = built();
    await start(dir);
    const kept = async (path: string) => (await fetch(server!.url + path)).headers.get("cache-control");
    expect(await kept("/assets/index-Bx3k9_aQ.js")).toContain("immutable");
    for (const path of ["/", "/sw.js", "/app.webmanifest", "/assets/logo.svg"]) expect(await kept(path)).toBe("no-cache");
    const etag = (await fetch(server!.url)).headers.get("etag")!;
    const again = () => fetch(server!.url, { headers: { "if-none-match": etag } });
    expect((await again()).status).toBe(304);
    writeFileSync(join(dir, "index.html"), "<title>a new build</title>");
    expect(await (await again()).text()).toBe("<title>a new build</title>");
  });

  it("gives away nothing beside it", async () => {
    const dir = built();
    symlinkSync("/etc/passwd", join(dir, "users.txt"));
    await start(dir);
    for (const path of ["/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/..%2f..%2fetc%2fpasswd", "/users.txt", "/.env", "/assets", "/assets/", "/%", "/%00"]) expect([path, await status(path)]).toEqual([path, 404]);
  });

  it("does not start with a directory that has none", async () => {
    await expect(start(tmpdir())).rejects.toThrow("no index.html");
  });
});
