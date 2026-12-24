// Who may use the server, and how they get in and out.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WS from "ws";
import { API_PREFIX, TjorchClient, type LoginsResponse, type OwnLogin } from "@tjorch/client";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";

let server: Running | undefined;
let others: Server[] = [];
afterEach(async () => {
  await server?.close();
  others.forEach((s) => (s.closeAllConnections(), s.close()));
  server = undefined;
  others = [];
});

async function start(options: Partial<ServeOptions> = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "tjorch-login-"));
  server = await serve({ dataDir, port: 0, person: "jo", docks: directoryDocks({ first: dataDir }), agents: {}, tickMs: 20, log: () => {}, ...options });
  return { dataDir, url: server.url, operator: new TjorchClient({ url: server.url, token: server.operatorToken }) };
}

/** A browser as far as logging in is concerned: it keeps cookies and follows nothing by itself. */
class Browser {
  readonly cookies = new Map<string, string>();
  constructor(private readonly url: string, private readonly headers: Record<string, string> = {}) {}

  get cookie() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  async fetch(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
    const res = await fetch(path.startsWith("/") ? this.url + API_PREFIX + path : path, {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: { cookie: this.cookie, origin: this.url, "idempotency-key": randomUUID(), ...this.headers, ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    for (const set of res.headers.getSetCookie()) {
      const [, name, value, rest] = /^([^=]+)=([^;]*);(.*)$/.exec(set)!;
      if (rest!.includes("Max-Age=0")) this.cookies.delete(name!);
      else this.cookies.set(name!, value!);
    }
    return res;
  }

  async post(path: string, body: unknown = {}, headers?: Record<string, string>): Promise<Record<string, any>> {
    const res = await this.fetch(path, { method: "POST", body, headers });
    return { status: res.status, ...((await res.json()) as Record<string, any>) };
  }

  async you() {
    return ((await (await this.fetch("/login")).json()) as { you: unknown }).you;
  }

  async refused() {
    return ((await (await this.fetch("/login")).json()) as { refused: string | null }).refused;
  }
}

const secretOf = (link: string) => /#invitation=([\w-]+)$/.exec(link)![1]!;
const PASSWORD = "correct horse battery";

async function joined(url: string, operator: TjorchClient, id: string, options?: { operator?: boolean }) {
  const browser = new Browser(url);
  const token = secretOf((await operator.invite(id, options)).link);
  expect(await browser.post("/login/invitation", { token, password: PASSWORD })).toMatchObject({ status: 200, you: { id } });
  return browser;
}

describe("people with a password", () => {
  it("come in by an invitation of the operator, which works once, and log in with what they chose", async () => {
    const { url, operator } = await start();
    expect(await operator.login()).toEqual({ login: "password", kind: "password", title: null, problem: null, refused: null, you: { kind: "person", id: "jo", operator: true } });
    const { person, link } = await operator.invite("kim", { name: "Kim" });
    expect(person).toMatchObject({ id: "kim", operator: false, joined: false });
    const browser = new Browser(url);
    const token = secretOf(link);
    expect(await browser.post("/login/invitation", { token })).toMatchObject({ person: "kim", name: "Kim", you: null });
    expect(await browser.post("/login/invitation", { token, password: "short" })).toMatchObject({ status: 400, error: "a password needs at least 12 characters" });
    for (const password of ["password2026", "123456789012", "aaaaaaaaaaaaaaa", "Kim123456789", "qwertyuiop12"]) expect(await browser.post("/login/invitation", { token, password }), password).toMatchObject({ status: 400, error: expect.stringContaining("among the first") });
    expect(await browser.post("/login/invitation", { token, password: PASSWORD })).toMatchObject({ you: { kind: "person", id: "kim", name: "Kim" } });
    expect(await browser.you()).toEqual({ kind: "person", id: "kim", name: "Kim" });
    expect(await browser.post("/login/invitation", { token, password: PASSWORD })).toMatchObject({ status: 404 });
    // Another browser of hers.
    const phone = new Browser(url);
    expect(await phone.post("/login", { person: "kim", password: "wrong wrong wrong" })).toMatchObject({ status: 401, error: "the name or the password is wrong" });
    expect(await phone.post("/login", { person: "nobody", password: PASSWORD })).toMatchObject({ status: 401, error: "the name or the password is wrong" });
    expect((await phone.fetch("/tasks")).status).toBe(401);
    expect(await phone.post("/login", { person: "kim", password: PASSWORD })).toMatchObject({ you: { id: "kim" } });
    expect((await phone.fetch("/tasks")).status).toBe(200);
    expect((await operator.people()).people).toMatchObject([{ id: "kim", joined: true, logins: 2, invitedUntil: null }]);
  });

  it("are operators or members; only operators see to people and plugins", async () => {
    const { url, operator } = await start();
    const [jo, kim, lee] = [await joined(url, operator, "jo"), await joined(url, operator, "kim"), await joined(url, operator, "lee", { operator: true })];
    expect([await jo.you(), await kim.you(), await lee.you()]).toMatchObject([{ operator: true }, {}, { operator: true }]);
    for (const path of ["/people/invite", "/people/remove", "/plugins/add", "/plugins/remove", "/plugins/check", "/plugins/inspect"]) {
      expect(await kim.post(path, { id: "max", source: "/nowhere" }), path).toMatchObject({ status: 403, error: "only an operator can do this" });
      expect((await lee.post(path, { id: "max", source: "/nowhere" })).status, path).not.toBe(403);
    }
    expect((await kim.fetch("/plugins")).status).toBe(403);
    expect((await kim.fetch("/people")).status).toBe(200); // whom one can share something with
  });

  it("leave nothing in the database that would let somebody else in", async () => {
    const { url, operator } = await start();
    const browser = await joined(url, operator, "kim");
    const link = secretOf((await operator.invite("lee")).link);
    await browser.post("/login", { person: "kim", password: PASSWORD });
    const { db } = server!.engine;
    const tables = db.prepare("select name from sqlite_master where type = 'table' and name not like 'search%'").all().map((t) => t.name as string);
    const everything = tables.map((t) => JSON.stringify(db.prepare(`select * from "${t}"`).all())).join("\n");
    expect(everything).toContain("scrypt:32768:8:3:");
    for (const secret of [PASSWORD, link, ...browser.cookies.values()]) expect(everything).not.toContain(secret);
  });

  it("wait longer and longer after wrong passwords, also when all come at once", async () => {
    const { url, operator } = await start();
    await joined(url, operator, "kim");
    const thief = new Browser(url);
    const tries = await Promise.all(Array.from({ length: 12 }, (_, i) => thief.post("/login", { person: "kim", password: `guess number ${i}` })));
    expect(tries.filter((t) => t.status === 401)).toHaveLength(5);
    expect(tries.find((t) => t.status === 403)!.error).toMatch(/^too many wrong passwords; try again in \d+ seconds$/);
  });

  it("are not locked out by strangers who guess or crowd the door", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const lee = await joined(url, operator, "lee");
    await kim.post("/logout");
    const stranger = new Browser(url);
    // More than fit in the queue, under names nobody has, and enough for kim that a stranger has to wait.
    const crowd = Array.from({ length: 40 }, (_, i) => stranger.post("/login", { person: i < 6 ? "kim" : `x${i}`, password: "a wrong guess" }));
    await Promise.race(crowd); // the first refusal: the queue is full
    expect(await kim.post("/login", { person: "kim", password: PASSWORD })).toMatchObject({ status: 200 });
    expect(await kim.post("/login/password", { old: PASSWORD, new: "another password" })).toMatchObject({ status: 200 });
    await Promise.all(crowd);
    await Promise.all(Array.from({ length: 6 }, () => stranger.post("/login", { person: "kim", password: "a wrong guess" })));
    const login = { person: "kim", password: "another password" };
    expect(await stranger.post("/login", login)).toMatchObject({ status: 403 });
    expect(await lee.post("/login", login)).toMatchObject({ status: 403 }); // what lee's browser keeps is good for lee only
    expect(await kim.post("/login", login)).toMatchObject({ status: 200 });
    // Guessing in a known browser has its own limit.
    const tries = await Promise.all(Array.from({ length: 8 }, () => kim.post("/login", { person: "kim", password: "a wrong guess" })));
    expect(tries.map((t) => t.status)).toEqual([401, 401, 401, 401, 401, 403, 403, 403]);
  }, 60_000); // some sixty passwords, each of which is meant to cost time

  it("cannot have the count of wrong passwords pushed out by a flood of names", async () => {
    const { url, operator } = await start();
    await joined(url, operator, "kim");
    const { People } = await import("../src/people.js");
    const people = new People(server!.engine, "password", () => {});
    const guess = (id: string) => people.verify(id, "a wrong guess").catch((err: Error) => err.message);
    await Promise.all(Array.from({ length: 6 }, () => guess("kim")));
    const flood = await Promise.all(Array.from({ length: 10_050 }, (_, i) => guess(`x${i}`)));
    expect(flood.filter((m) => m.startsWith("too many people"))).toHaveLength(10_030);
    const { failures } = people as unknown as { failures: Map<string, unknown> };
    expect([failures.has("kim"), failures.size]).toEqual([true, 21]);
    expect(await guess("x".repeat(101))).toBe("the name or the password is wrong");
    expect(failures.size).toBe(21);
  });

  it("change their password with the old one, which signs every other browser out", async () => {
    const { url, operator } = await start();
    const [here, there] = [await joined(url, operator, "kim"), new Browser(url)];
    await there.post("/login", { person: "kim", password: PASSWORD });
    expect(await here.post("/login/password", { old: "not the old one", new: "another password" })).toMatchObject({ status: 403, error: "the old password is wrong" });
    expect(await here.post("/login/password", { old: PASSWORD, new: "another password" })).toMatchObject({ status: 200, you: { id: "kim" } });
    expect([await here.you(), await there.you()]).toEqual([{ kind: "person", id: "kim" }, null]);
    expect((await there.post("/login", { person: "kim", password: PASSWORD })).status).toBe(401);
  });

  it("leave a line in the log for every wrong password, without what was typed", async () => {
    const lines: string[] = [];
    const { url, operator } = await start({ log: (line) => lines.push(line) });
    const kim = await joined(url, operator, "kim");
    await new Browser(url).post("/login", { person: "kim", password: "a wrong guess" });
    await new Browser(url).post("/login", { person: "\u001b[2Jhorse battery", password: "a wrong guess" });
    await kim.post("/login/password", { old: "a wrong guess", new: "another password" });
    expect(lines).toEqual([
      'login failed: a wrong password for "kim", 1 in a row',
      'login failed: a wrong password for "?[2…", who does not exist here or has no password, 1 in a row',
      'login failed: a wrong password for "kim", 1 in a row from a browser that has been used before',
    ]);
  });

  it("change the password of the operator with the token, once there is one", async () => {
    const { url, operator } = await start();
    await expect(operator.changePassword(PASSWORD, "another password")).rejects.toMatchObject({ status: 409, message: expect.stringContaining('"jo" has no password yet') });
    const phone = await joined(url, operator, "jo");
    expect(await operator.changePassword(PASSWORD, "another password")).toEqual({ you: { kind: "person", id: "jo", operator: true } });
    expect(await phone.you()).toBeNull();
    expect((await operator.people()).people).toMatchObject([{ id: "jo", logins: 0 }]);
  });

  it("are not let in by a password that was replaced, or whose owner was removed, while it was being checked", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    await joined(url, operator, "lee");
    const token = secretOf((await operator.invite("kim")).link);
    const thief = new Browser(url);
    const crowd = Array.from({ length: 8 }, (_, i) => thief.post("/login", { person: `x${i}`, password: PASSWORD }));
    const late = ["kim", "lee"].map((person) => new Browser(url).post("/login", { person, password: PASSWORD }));
    await new Promise((r) => setTimeout(r, 50));
    await operator.removePerson("lee");
    expect(await kim.post("/login/invitation", { token, password: "another password" })).toMatchObject({ status: 200 });
    expect((await Promise.all(late)).map((l) => l.status)).toEqual([401, 401]);
    await Promise.all(crowd);
    // Two changes at once: the second began with a password that is not the one any more.
    const { People } = await import("../src/people.js");
    const [one, two] = [new People(server!.engine, "password", () => {}), new People(server!.engine, "password", () => {})];
    const results = await Promise.allSettled([one, two].map((p, i) => p.changePassword("kim", "another password", `and one more, ${i}`, "a login")));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("get a new password by a new invitation, which replaces the old link", async () => {
    const { url, operator } = await start();
    const old = await joined(url, operator, "kim");
    const [first, second] = [secretOf((await operator.invite("kim")).link), secretOf((await operator.invite("kim")).link)];
    expect(await old.you()).not.toBeNull(); // nothing changes before the link is used
    const browser = new Browser(url);
    expect((await browser.post("/login/invitation", { token: first, password: "another password" })).status).toBe(404);
    expect((await browser.post("/login/invitation", { token: second, password: "another password" })).status).toBe(200);
    expect(await old.you()).toBeNull();
    await expect(operator.invite("Kim")).rejects.toMatchObject({ code: "conflict" });
    await expect(operator.invite("*")).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("a login", () => {
  /** Opens the event stream and the socket of a terminal, and says when they are over. */
  async function open(url: string, browser: Browser) {
    const res = await browser.fetch("/events", { headers: { accept: "text/event-stream" } });
    const reader = res.body!.getReader();
    await reader.read();
    const stream = (async () => {
      while (!(await reader.read().catch(() => ({ done: true }))).done);
      return "over";
    })();
    return { stream };
  }

  it("ends with signing out, here or everywhere, together with what is open for it", async () => {
    const { url, operator } = await start();
    const [one, two, three] = [await joined(url, operator, "kim"), new Browser(url), new Browser(url)];
    for (const b of [two, three]) await b.post("/login", { person: "kim", password: PASSWORD });
    const streams = await Promise.all([one, two, three].map((b) => open(url, b)));
    const stolen = one.cookie;
    expect(await one.post("/logout")).toMatchObject({ status: 200, redirect: null });
    expect(await streams[0]!.stream).toBe("over");
    expect([...one.cookies.keys()]).toEqual([expect.stringContaining("known")]);
    expect((await fetch(`${url}${API_PREFIX}/tasks`, { headers: { cookie: stolen } })).status).toBe(401);
    expect(await Promise.race([streams[1]!.stream, new Promise((r) => setTimeout(() => r("still open"), 100))])).toBe("still open");
    expect((await two.post("/logout", { everywhere: true })).status).toBe(200);
    expect(await Promise.all([streams[1]!.stream, streams[2]!.stream])).toEqual(["over", "over"]);
    expect(await three.you()).toBeNull();
  });

  it("closes the terminal it had open, which itself runs on", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tjorch-login-"));
    writeFileSync(join(dataDir, "cli"), `#!/bin/sh\ncase " $* " in *" -p "*) cat >/dev/null; echo '{"type":"system","session_id":"s"}'; sleep 30;; *) echo ready; cat > ${join(dataDir, "written")};; esac\n`, { mode: 0o755 });
    const { url, operator } = await start({ dataDir, agents: { a: { adapter: "claude", command: join(dataDir, "cli") } }, run: { killGraceMs: 100 } });
    const kim = await joined(url, operator, "kim");
    const { engine } = server!;
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(check()).toBe(true);
    };
    const { task } = await kim.post("/tasks", { goal: "g", agent: "a", writes: [] });
    await until(() => !!engine.currentSession(task.id)?.nativeId);
    const { id } = engine.currentSession(task.id)!;
    await kim.post(`/sessions/${id}/takeover`, { when: "now" });
    await until(() => engine.activeWait(task.id)?.kind === "takeover");
    const socket = new WS(`${url.replace("http", "ws")}${API_PREFIX}/sessions/${id}/terminal`, ["tjorch-terminal"], { headers: { cookie: kim.cookie, origin: url } });
    const closed = new Promise((resolve) => socket.on("close", resolve));
    expect(String(await new Promise((resolve) => socket.once("message", resolve)))).toContain('"controller":true');
    socket.send(JSON.stringify({ type: "input", data: "before\n" }));
    const written = join(dataDir, "written");
    await until(() => existsSync(written) && readFileSync(written, "utf8") === "before\n");
    socket.pause(); // a client that does not want to hear that it is over
    await kim.post("/logout");
    socket.send(JSON.stringify({ type: "input", data: "after\n" }));
    await new Promise((r) => setTimeout(r, 200));
    expect(readFileSync(written, "utf8")).toBe("before\n");
    socket.resume();
    expect(await closed).toBe(4401);
    expect(engine.currentSession(task.id)!.terminal).toBe(true);
  });

  it("changes nobody's name but that of whom it belongs to", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    expect(await kim.post("/people/name", { name: "Jo", id: "jo" })).toMatchObject({ status: 400 });
    expect(await kim.post("/people/name", { name: " Kim Sommer " })).toMatchObject({ status: 200, people: [{ id: "kim", name: "Kim Sommer", operator: false }] });
    expect(await kim.you()).toEqual({ kind: "person", id: "kim", name: "Kim Sommer" });
    for (const name of ["", "  ", "two\nlines", "x".repeat(101), 7]) expect(await kim.post("/people/name", { name })).toMatchObject({ status: 400 });
    // The operator has the token and was never invited.
    expect((await operator.rename("Jo Berger")).people).toMatchObject([{ id: "jo", name: "Jo Berger", operator: true, joined: false }, { id: "kim" }]);
    expect((await operator.login()).you).toEqual({ kind: "person", id: "jo", name: "Jo Berger", operator: true });
    expect((await operator.events()).events.filter((e) => e.kind === "person.renamed").map((e) => e.payload.person)).toEqual(["kim", "jo"]);
  });

  it("ends when the person is removed; the operator of the machine cannot be", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const { stream } = await open(url, kim);
    await operator.removePerson("kim");
    expect(await stream).toBe("over");
    expect(await kim.you()).toBeNull();
    expect((await kim.post("/login", { person: "kim", password: PASSWORD })).status).toBe(401);
    await joined(url, operator, "jo");
    await expect(operator.removePerson("jo")).rejects.toMatchObject({ status: 409 });
    expect((await operator.events()).events.filter((e) => e.kind.startsWith("person.")).map((e) => [e.kind, e.payload.person])).toEqual([["person.invited", "kim"], ["person.joined", "kim"], ["person.removed", "kim"], ["person.invited", "jo"], ["person.joined", "jo"]]);
  });

  it("leaves the operator what the person had going, stopped, also if they came through a login in front", async () => {
    const { url, operator } = await start({ agents: { a: { command: "true" } }, maxParallel: 0 });
    const kim = await joined(url, operator, "kim");
    const { task } = await kim.post("/tasks", { goal: "g", agent: "a", writes: [] });
    const { automation } = await kim.post("/automations", { goal: "look", agent: "a", schedule: "0 7 * * *", writes: [] });
    expect((await operator.tasks()).items).toEqual([]);
    expect(await operator.removePerson("kim")).toEqual({ people: [], stopped: { tasks: [task.id], automations: [automation.id] } });
    expect((await operator.tasks({ needs: "person" })).items).toMatchObject([{ id: task.id, person: "jo", wait: { kind: "person", reason: "kim, whom this worked for, was removed" } }]);
    expect((await operator.automations()).items).toMatchObject([{ id: automation.id, person: "jo", enabled: false }]);
    server!.engine.spaces.own("lee"); // whom a plugin verifies with every request
    expect(await operator.removePerson("lee")).toMatchObject({ stopped: { tasks: [] } });
    await expect(operator.removePerson("lee")).rejects.toMatchObject({ status: 404 });
  });

  it("ends for a request as well that has begun and not been sent to its end", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const { request } = await import("node:http");
    const status = new Promise((resolve) => {
      const req = request(`${url}${API_PREFIX}/pause`, { method: "POST", headers: { cookie: kim.cookie, "idempotency-key": "k" } }, (res) => (res.resume(), resolve(res.statusCode)));
      req.write('{"reason":');
      setTimeout(async () => (await operator.removePerson("kim"), req.end('"x"}')), 100);
    });
    expect(await status).toBe(401);
    expect((await operator.status()).pause).toBeNull();
  });

  it("ends after 30 days without use, not while it is used", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const { engine } = server!;
    const seen = (days: number) => engine.run("update logins set seen_at = ?", new Date(Date.now() - days * 86_400_000).toISOString());
    seen(29);
    expect(await kim.you()).not.toBeNull();
    expect((engine.one("select seen_at from logins")!.seen_at as string) > new Date(Date.now() - 60_000).toISOString()).toBe(true);
    seen(31);
    expect(await kim.you()).toBeNull();
  });

  it("ends after 90 days however much it is used", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const { engine } = server!;
    const now = engine.now.bind(engine);
    const at = async (days: number) => {
      Object.assign(engine, { now: () => new Date(now().getTime() + days * 86_400_000) });
      return (await kim.you()) !== null;
    };
    expect([await at(29), await at(58), await at(87), await at(91)]).toEqual([true, true, true, false]);
  });

  it("cannot be used by a page of another site", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    for (const origin of ["https://evil.example", "http://127.0.0.1:1", "null", url.replace("http:", "https:")]) expect(await kim.post("/pause", { reason: "x" }, { origin }), origin).toMatchObject({ status: 403, error: "a page of another site cannot do this" });
    // Nor can a page log somebody in as somebody else.
    expect(await new Browser(url).post("/login", { person: "kim", password: PASSWORD }, { origin: "https://evil.example" })).toMatchObject({ status: 403 });
    expect((await kim.post("/pause", { reason: "x" })).status).toBe(200);
    const socket = new WS(`${url.replace("http", "ws")}${API_PREFIX}/sessions/1/terminal`, ["tjorch-terminal"], { headers: { cookie: kim.cookie, origin: "https://evil.example" } });
    expect(await new Promise((resolve) => socket.on("error", (err) => resolve(err.message)))).toContain("403");
  });

  it("is taken from no cookie another name of the same domain has set", async () => {
    const { url, operator } = await start({ publicUrls: ["https://tjorch.example"] });
    const token = (await joined(url, operator, "kim")).cookies.values().next().value!;
    const { request } = await import("node:http");
    const status = (name: string) => new Promise((resolve) => request(`${url}${API_PREFIX}/tasks`, { headers: { host: "tjorch.example", cookie: `${name}=${token}` } }, (res) => (res.resume(), resolve(res.statusCode))).end());
    expect([await status("tjorch_login"), await status("__Host-tjorch_login")]).toEqual([401, 200]);
  });

  it("has a cookie no script can read, and only travels encrypted where the address is", async () => {
    const { url, operator } = await start({ publicUrls: ["https://tjorch.example"] });
    const { link } = await operator.invite("kim");
    expect(link).toMatch(/^https:\/\/tjorch\.example\/#invitation=/);
    const accept = async (headers: Record<string, string>) => {
      const { request } = await import("node:http"); // fetch does not let one say the host
      return new Promise<string>((resolve) => {
        const req = request(`${url}${API_PREFIX}/login`, { method: "POST", headers: { "idempotency-key": "k", ...headers } }, (res) => (res.resume(), resolve(res.headers["set-cookie"]![0]!)));
        req.end(JSON.stringify({ person: "kim", password: PASSWORD }));
      });
    };
    await new Browser(url).post("/login/invitation", { token: secretOf(link), password: PASSWORD });
    expect(await accept({ host: "tjorch.example" })).toMatch(/^__Host-tjorch_login=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    expect(await accept({ origin: "https://tjorch.example" })).toMatch(/; Secure$/); // a proxy that says its own name for the server
    expect(await accept({})).toMatch(/^tjorch_login\d+=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/); // a name per port, or two servers on one machine sign each other's people out
  });
});

describe("the login of a command line", () => {
  /** A command line that asks to be let in. */
  async function ask(url: string, name = "laptop") {
    const token = randomUUID() + randomUUID();
    const api = new TjorchClient({ url, token });
    return { token, api, ...(await api.askForLogin(name, createHash("sha256").update(token).digest("hex"))) };
  }
  async function letIn(url: string, browser: Browser, name?: string) {
    const line = await ask(url, name);
    expect(await browser.post("/login/device/confirm", { code: line.code })).toMatchObject({ status: 200, device: name ?? "laptop" });
    return line;
  }
  const list = async (browser: Browser) => ((await (await browser.fetch("/logins")).json()) as LoginsResponse).logins;

  it("is made by its code in a browser, for the person there, and the code works once", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const line = await ask(url);
    expect(line).toMatchObject({ code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), page: `${url}/#/logins`, minutes: 10 });
    expect((await line.api.login()).you).toBeNull();
    await expect(line.api.status()).rejects.toMatchObject({ code: "unauthorized" });
    expect((await new Browser(url).post("/login/device/confirm", { code: line.code })).status).toBe(401);

    const wrong = { status: 404, error: "no command line has this code: there is a mistake in it, it has been used, or it is older than ten minutes" };
    expect(await kim.post("/login/device/confirm", { code: "AAAA-BBBB" })).toMatchObject(wrong);
    // As somebody types it from another screen.
    const { device, logins } = await kim.post("/login/device/confirm", { code: ` ${line.code.toLowerCase().replace("-", " ")}` });
    expect(device).toBe("laptop");
    expect(logins.map((l: OwnLogin) => [l.device, l.current])).toEqual(expect.arrayContaining([[null, true], ["laptop", false]]));
    expect(await kim.post("/login/device/confirm", { code: line.code })).toMatchObject(wrong);

    expect((await line.api.login()).you).toEqual({ kind: "person", id: "kim" });
    await line.api.rename("Kim");
    expect(await kim.you()).toEqual({ kind: "person", id: "kim", name: "Kim" });
    await expect(line.api.invite("lee")).rejects.toMatchObject({ code: "forbidden" });
    const { engine } = server!;
    expect(engine.all("select payload from events where kind = 'person.device_admitted'").map(({ payload }) => JSON.parse(payload as string))).toEqual([{ person: "kim", device: "laptop" }]);
    expect(JSON.stringify(engine.all("select * from logins"))).not.toContain(line.token);
  });

  it("is asked for with a token of its own, whose code is good for ten minutes", async () => {
    const { url, operator } = await start();
    const api = new TjorchClient({ url });
    await expect(api.askForLogin("laptop", "secret")).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("token must be the SHA-256") });
    await expect(api.askForLogin(" ", "0".repeat(64))).rejects.toMatchObject({ code: "invalid_input" });
    // Whoever asks once more has not seen the first answer.
    const [first, second] = [await api.askForLogin("laptop", "0".repeat(64)), await api.askForLogin("laptop", "0".repeat(64))];
    await expect(operator.confirmLogin(first.code)).rejects.toMatchObject({ code: "not_found" });
    const { now } = Date;
    try {
      Date.now = () => now() + 11 * 60_000;
      await expect(operator.confirmLogin(second.code)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      Date.now = now;
    }
    expect((await operator.confirmLogin(second.code)).device).toBe("laptop");
    const again = await api.askForLogin("laptop", "0".repeat(64));
    await expect(operator.confirmLogin(again.code)).rejects.toMatchObject({ code: "conflict", message: "this command line is logged in already" });
  });

  it("lets in nobody else, and does not outlast the login it was made with", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const { engine } = server!;
    engine.run("update logins set ends_at = ?", "2999-01-01T00:00:00.000Z");
    const line = await letIn(url, kim);
    expect((await line.api.logins()).logins.find(({ current }) => current)).toMatchObject({ device: "laptop", endsAt: "2999-01-01T00:00:00.000Z" });
    await expect(line.api.confirmLogin((await ask(url)).code)).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("a command line cannot let in another one") });
    // The operator token has no end to pass on.
    const theirs = await ask(url, "workshop");
    await operator.confirmLogin(theirs.code);
    expect((await theirs.api.login()).you).toMatchObject({ kind: "person", id: "jo" });
    const [own] = (await theirs.api.logins()).logins;
    expect(Date.parse(own!.endsAt!) - Date.now()).toBeGreaterThan(89 * 86_400_000);
    expect((await operator.logins()).logins).toMatchObject([{ device: "workshop", current: false }]);
  });

  it("is ended from every other one, by itself, and with the person", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const lee = await joined(url, operator, "lee");
    const [laptop, workshop] = [await letIn(url, kim), await letIn(url, kim, "workshop")];
    const id = (await list(kim)).find(({ device }) => device === "laptop")!.id;
    expect(await lee.post("/logins/end", { login: id })).toMatchObject({ status: 404, error: "you have no such login any more" });
    const { logins } = await kim.post("/logins/end", { login: id });
    expect(new Set(logins.map(({ device }: OwnLogin) => device))).toEqual(new Set([null, "workshop"]));
    expect((await laptop.api.login()).you).toBeNull();
    expect(await workshop.api.logOut()).toEqual({ redirect: null });
    expect((await workshop.api.login()).you).toBeNull();
    expect(await kim.you()).toMatchObject({ id: "kim" });

    const last = await letIn(url, kim);
    await last.api.endLogin((await list(kim)).find(({ device }) => device === null)!.id);
    expect(await kim.you()).toBeNull();
    await operator.removePerson("kim");
    expect((await last.api.login()).you).toBeNull();
  });

  it("changes the password as a browser does, and stays; a new password from elsewhere ends it", async () => {
    const { url, operator } = await start();
    const kim = await joined(url, operator, "kim");
    const [laptop, workshop] = [await letIn(url, kim), await letIn(url, kim, "workshop")];
    expect(await laptop.api.changePassword(PASSWORD, "another password")).toEqual({ you: { kind: "person", id: "kim" } });
    expect([(await laptop.api.login()).you, (await workshop.api.login()).you, await kim.you()]).toEqual([{ kind: "person", id: "kim" }, null, null]);
    await kim.post("/login", { person: "kim", password: "another password" });
    expect((await kim.post("/login/password", { old: "another password", new: PASSWORD })).status).toBe(200);
    expect((await laptop.api.login()).you).toBeNull();
    expect(await kim.you()).toMatchObject({ id: "kim" });
  });
});

describe("the server", () => {
  it("does not start with an operator token that is none", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tjorch-login-"));
    writeFileSync(join(dataDir, "operator-token"), "\n");
    await expect(start({ dataDir })).rejects.toThrow("operator-token is empty or too short to be safe");
  });

  it("is used by a client in a browser for coming in and going out", async () => {
    const { url, operator } = await start();
    const browser = new Browser(url);
    const kim = new TjorchClient({ url, fetch: ((path: string, init: RequestInit) => browser.fetch(path, { method: init.method, headers: { ...(init.headers as Record<string, string>) }, body: init.body === undefined ? undefined : JSON.parse(init.body as string) })) as typeof fetch });
    const token = secretOf((await operator.invite("kim", { name: "Kim" })).link);
    expect(await kim.invitation(token)).toEqual({ person: "kim", name: "Kim", you: null });
    expect((await kim.invitation(token, { password: PASSWORD })).you).toMatchObject({ id: "kim" });
    await kim.logOut();
    expect((await kim.login()).you).toBeNull();
    await expect(kim.logIn("kim", "something else")).rejects.toThrow();
    expect((await kim.logIn("kim", PASSWORD)).you).toMatchObject({ id: "kim" });
    expect(kim.loginStart("/#/task/3")).toBe(`${url}${API_PREFIX}/login/start?return=%2F%23%2Ftask%2F3`);
  });

  it("tells browsers to keep no answers, and to run and send nothing but its own", async () => {
    const { url } = await start();
    const answer = await fetch(`${url}${API_PREFIX}/login`);
    expect([answer.headers.get("cache-control"), answer.headers.get("x-content-type-options")]).toEqual(["no-store", "nosniff"]);
    const page = await fetch(url);
    for (const rule of ["default-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"]) expect(page.headers.get("content-security-policy")).toContain(rule);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
  });
});

describe("the way to log in", () => {
  it("is exactly one: what a plugin says counts only if config.toml names it, and passwords do not then", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tjorch-login-"));
    writeFileSync(join(dataDir, "front.mjs"), `export default { name: "front", apiVersion: 2, register(api) { api.identity.register(({ headers }) => (headers["x-who"] ? { kind: "person", id: headers["x-who"] } : null)); } };`);
    const first = await start({ dataDir, plugins: ["./front.mjs"] });
    const kim = await joined(first.url, first.operator, "kim");
    expect((await fetch(`${first.url}${API_PREFIX}/tasks`, { headers: { "x-who": "lee" } })).status).toBe(401);
    expect((await first.operator.plugins()).plugins[0]).toMatchObject({ running: true, note: 'nobody logs in with it: config.toml says login = "password"' });
    await server!.close();
    const second = await start({ dataDir, plugins: ["./front.mjs"], login: "front" });
    expect(await second.operator.login()).toMatchObject({ login: "front", kind: "request" });
    expect(await new Browser(second.url, { "x-who": "lee" }).you()).toEqual({ kind: "person", id: "lee" });
    const again = new Browser(second.url);
    for (const [name, value] of kim.cookies) again.cookies.set(name.replace(/\d+$/, new URL(second.url).port), value);
    expect(await again.you()).toBeNull();
    expect((await again.post("/login", { person: "kim", password: PASSWORD })).status).toBe(409);
    await expect(second.operator.invite("max")).rejects.toMatchObject({ code: "invalid_state" });
    await expect(second.operator.askForLogin("laptop", "0".repeat(64))).rejects.toMatchObject({ code: "invalid_state", message: expect.stringContaining("has to see every request") });
  });

  it("is never replaced by another when the plugin is missing; the operator still gets in", async () => {
    const { url, operator } = await start({ login: "gone" });
    expect(await operator.login()).toMatchObject({ login: "gone", problem: expect.stringContaining('the plugin "gone"'), you: { id: "jo" } });
    expect((await new Browser(url).post("/login", { person: "jo", password: PASSWORD })).status).toBe(409);
    const lee = new Browser(url);
    expect((await lee.fetch("/login/start")).headers.get("location")).toBe("/");
    expect(await lee.refused()).toContain('the plugin "gone"');
  });
});

/** An OpenID Connect provider that logs in whoever `person` says without asking. */
async function fakeProvider(person: () => Record<string, unknown>) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = (claims: object, key = privateKey) => {
    const text = `${b64({ alg: "RS256", kid: "k1" })}.${b64(claims)}`;
    return `${text}.${sign("sha256", Buffer.from(text), key).toString("base64url")}`;
  };
  const codes = new Map<string, URLSearchParams>();
  const provider = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (url.pathname === "/.well-known/openid-configuration") return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`, end_session_endpoint: `${issuer}/logout` });
    if (url.pathname === "/keys") return json(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] });
    if (url.pathname === "/authorize") {
      const code = randomUUID();
      codes.set(code, url.searchParams);
      return res.writeHead(302, { location: `${url.searchParams.get("redirect_uri")}?code=${code}&state=${url.searchParams.get("state")}` }).end();
    }
    if (url.pathname === "/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const sent = new URLSearchParams(body);
      const asked = codes.get(sent.get("code")!);
      codes.delete(sent.get("code")!);
      const right = asked && sent.get("redirect_uri") === asked.get("redirect_uri") && createHash("sha256").update(sent.get("code_verifier")!).digest("base64url") === asked.get("code_challenge") && req.headers.authorization === `Basic ${Buffer.from("tjorch:shh").toString("base64")}`;
      if (!right) return json(400, { error: "invalid_grant" });
      const now = Math.floor(Date.now() / 1000);
      return json(200, { id_token: signed({ iss: issuer, aud: "tjorch", iat: now, exp: now + 60, nonce: asked.get("nonce"), ...person() }) });
    }
    json(404, {});
  });
  others.push(provider);
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  return { issuer, signed };
}

describe("a central login, with the example plugin for OpenID Connect", () => {
  const EXAMPLE = join(import.meta.dirname, "../../../examples/oidc-login");
  process.env.TJORCH_TEST_OIDC_SECRET = "shh";

  async function withProvider(person: Record<string, unknown>) {
    const who = { ...person };
    const { issuer, signed } = await fakeProvider(() => who);
    const config = { issuer, clientId: "tjorch", clientSecretEnv: "TJORCH_TEST_OIDC_SECRET", rolesClaim: "access.roles", members: ["tjorch"], operators: ["tjorch-admin"], loginHours: 12, title: "Log in at home" };
    const logged: string[] = [];
    const started = await start({ log: (line) => void logged.push(line), login: "oidc-login", plugin: { "oidc-login": config } });
    await started.operator.addPlugin(EXAMPLE);
    /** Goes to the provider and comes back. */
    const logIn = async (browser: Browser, back = "/#/task/7") => {
      const there = await browser.fetch(`/login/start?return=${encodeURIComponent(back)}`);
      const here = await fetch(there.headers.get("location")!, { redirect: "manual" });
      return { address: here.headers.get("location")!, res: await browser.fetch(here.headers.get("location")!) };
    };
    return { ...started, logged, who, issuer, signed, logIn };
  }
  const KIM = { sub: "9f1c", name: "Kim", sid: "session-1", access: { roles: ["tjorch"] } };

  it("sends the browser there and takes it back as the person the provider signed for", async () => {
    const { url, operator, logged, who, logIn } = await withProvider(KIM);
    expect(await operator.login()).toMatchObject({ login: "oidc-login", kind: "redirect", title: "Log in at home", problem: null });
    const browser = new Browser(url);
    const { res } = await logIn(browser);
    expect([res.status, res.headers.get("location")]).toEqual([302, "/#/task/7"]);
    expect(await browser.you()).toEqual({ kind: "person", id: "9f1c", name: "Kim" });
    expect(server!.engine.one("select ends_at from logins")!.ends_at).not.toBeNull();
    // Roles are the provider's business, and looked at with every login.
    who.access = { roles: ["tjorch-admin"] };
    expect((await logIn(browser)).res.status).toBe(302);
    expect(await browser.you()).toMatchObject({ id: "9f1c", operator: true });
    expect((await operator.events()).events.filter((e) => e.kind === "person.joined")).toHaveLength(1);
    // What comes back in the address writes no lines of its own into the log.
    const lied = new Browser(url);
    const away = new URL((await lied.fetch("/login/start")).headers.get("location")!);
    await lied.fetch(`/login/callback?state=${away.searchParams.get("state")}&error_description=no%0Aeverything+is+fine`);
    expect(logged.at(-1)).toBe("login failed: no everything is fine");
  });

  it("leaves it to the web UI to say why somebody was not let in, and shows it to whoever is in and goes back", async () => {
    const { url, logged, who, logIn } = await withProvider({ ...KIM, access: { roles: [] } });
    const browser = new Browser(url);
    const { address, res } = await logIn(browser);
    expect([res.status, res.headers.get("location")]).toEqual([302, "/"]);
    expect(await browser.refused()).toBe("your account is not allowed to use this tjorch");
    expect(await new Browser(url).refused()).toBeNull(); // nobody else is told
    expect((await browser.fetch(address)).headers.get("location")).toBe("/");
    expect(await browser.refused()).toBe("this login was not started in this browser, or it took too long");
    who.access = { roles: ["tjorch"] };
    const again = await logIn(browser);
    expect([await browser.you(), await browser.refused()]).toEqual([{ kind: "person", id: "9f1c", name: "Kim" }, null]);
    const lines = logged.length;
    const back = await browser.fetch(again.address);
    expect([back.status, back.headers.get("location"), await browser.refused(), logged.length]).toEqual([302, "/", null, lines]);
  });

  it("believes only a token that is for this login, and forgets who came in another way than the one that is active", async () => {
    const { url, who, logIn } = await withProvider(KIM);
    for (const wrong of [{ nonce: "of another login" }, { aud: "another program" }, { exp: 1000 }, { iss: "https://evil.example" }]) {
      const before = { ...who };
      Object.assign(who, wrong);
      const refused = new Browser(url);
      await logIn(refused);
      expect([await refused.you(), await refused.refused()], JSON.stringify(wrong)).toEqual([null, expect.any(String)]);
      for (const key of Object.keys(wrong)) delete who[key as keyof typeof who];
      Object.assign(who, before);
    }
    const browser = new Browser(url);
    await logIn(browser);
    expect(await browser.you()).not.toBeNull();
    server!.engine.run("update logins set source = 'password'"); // as if made before config.toml named the plugin
    expect(await browser.you()).toBeNull();
  });

  it("takes only the browser that was sent away, and sends it nowhere else", async () => {
    const { url, logIn } = await withProvider(KIM);
    const attacker = new Browser(url);
    const there = await attacker.fetch("/login/start");
    const here = await fetch(there.headers.get("location")!, { redirect: "manual" });
    const victim = new Browser(url);
    await victim.fetch(here.headers.get("location")!);
    expect([await victim.you(), await victim.refused()]).toEqual([null, "this login was not started in this browser, or it took too long"]);
    for (const back of ["https://evil.example", "//evil.example", "/\\evil.example", "/\n/evil.example", "/ü"]) expect((await logIn(new Browser(url), back)).res.headers.get("location"), back).toBe("/");
  });

  it("signs out there as well, and here when it happened there", async () => {
    const { url, issuer, signed, logIn } = await withProvider(KIM);
    const [one, two] = [new Browser(url), new Browser(url)];
    await logIn(one);
    await logIn(two);
    const { redirect } = await one.post("/logout");
    expect(new URL(redirect).pathname).toBe("/logout");
    expect(new URL(redirect).searchParams.get("post_logout_redirect_uri")).toBe(`${url}/`);
    const notify = async (claims: object, key?: Parameters<typeof signed>[1]) =>
      (await fetch(`${url}${API_PREFIX}/login/notify`, { method: "POST", body: new URLSearchParams({ logout_token: signed({ iss: issuer, aud: "tjorch", iat: Math.floor(Date.now() / 1000), events: { "http://schemas.openid.net/event/backchannel-logout": {} }, ...claims }, key) }) })).status;
    expect(await notify({ sid: "session-1" }, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey)).toBe(400);
    expect(await notify({ sid: "session-1", aud: "somebody else" })).toBe(400);
    expect(await two.you()).not.toBeNull();
    expect(await notify({ sid: "session-1" })).toBe(200);
    expect(await two.you()).toBeNull();
  });
});
