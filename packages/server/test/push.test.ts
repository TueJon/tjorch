// Web push: the encryption against the examples of the standards, the addresses it goes to, and who is told what and when.
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { createServer, request, type RequestListener } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TjorchClient, type EndTurn, type PushMessage } from "@tjorch/client";
import { copyDbFile, person } from "@tjorch/core";
import { directoryDocks } from "../../core/test/docks.js";
import { serve, type Running, type ServeOptions } from "../src/index.js";
import { Level } from "../src/level.js";
import { encrypt, keyProblem, ServerKey } from "../src/push/crypto.js";
import { addressProblem, isPublic, post, publicOnly, type Answer, type Post } from "../src/push/post.js";
import { endWith } from "../../core/test/helpers.js";

const bytes = (text: string) => Buffer.from(text.replace(/\s/g, ""), "base64url");

/** A browser: its keys, and what it makes of a message (RFC 8291 from the other side). */
class Phone {
  private readonly ecdh = createECDH("prime256v1");
  private readonly auth = randomBytes(16);
  readonly keys = { p256dh: this.ecdh.generateKeys().toString("base64url"), auth: this.auth.toString("base64url") };
  constructor(readonly endpoint: string) {}

  read(body: Buffer): PushMessage {
    const [salt, theirs, sealed] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
    const derive = (from: Buffer, by: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync("sha256", from, by, info, length));
    const shared = derive(this.ecdh.computeSecret(theirs), this.auth, Buffer.concat([Buffer.from("WebPush: info\0"), this.ecdh.getPublicKey(), theirs]), 32);
    const open = createDecipheriv("aes-128-gcm", derive(shared, salt, "Content-Encoding: aes128gcm\0", 16), derive(shared, salt, "Content-Encoding: nonce\0", 12));
    open.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
    return JSON.parse(text.subarray(0, text.lastIndexOf(2)).toString()) as PushMessage;
  }
}

describe("the encryption", () => {
  it("makes of the example in RFC 8291 what stands there", () => {
    const sent = encrypt(
      Buffer.from("When I grow up, I want to be a watermelon"),
      { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      0,
      { salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"), key: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") },
    );
    expect(sent.toString("base64url")).toBe(bytes(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
      mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
      pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`).toString("base64url"));
  });

  it("gives every message the same length, below what a push service has to take", () => {
    const phone = new Phone("");
    const sent = ["", "short", "x".repeat(2000)].map((title) => encrypt(Buffer.from(JSON.stringify({ kind: "test", title })), phone.keys, 2048));
    expect(sent.map((body) => body.length)).toEqual([2151, 2151, 2151]);
    expect(phone.read(sent[2]!)).toEqual({ kind: "test", title: "x".repeat(2000) });
  });

  it("signs who sends as RFC 8292 wants it, and checks the example there the same way", () => {
    const signedBy = (header: string) => {
      const [, token, key] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(header)!;
      const [head, body, signature] = token!.split(".") as [string, string, string];
      const point = bytes(key!);
      const jwk = { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") };
      const right = verify("sha256", Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, bytes(signature));
      return { right, head: JSON.parse(bytes(head).toString()) as object, body: JSON.parse(bytes(body).toString()) as object };
    };
    expect(signedBy(`vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA, k=BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs`)).toMatchObject({ right: true, body: { sub: "mailto:push@example.com" } });
    const key = new ServerKey(ServerKey.create());
    const now = Date.UTC(2026, 0, 1);
    const header = key.authorization("https://push.example.net", "https://tjorch.example.com", now);
    expect(signedBy(header)).toEqual({ right: true, head: { typ: "JWT", alg: "ES256" }, body: { aud: "https://push.example.net", exp: now / 1000 + 12 * 3600, sub: "https://tjorch.example.com" } });
    expect(key.authorization("https://push.example.net", "https://tjorch.example.com", now + 3_600_000)).toBe(header);
    expect(key.authorization("https://push.example.net", "https://tjorch.example.com", now + 7 * 3_600_000)).not.toBe(header);
    expect(keyProblem(new Phone("").keys)).toBeNull();
    expect(keyProblem({ ...new Phone("").keys, auth: "AAAA" })).toContain("16 bytes");
    expect(keyProblem({ ...new Phone("").keys, p256dh: Buffer.alloc(65, 4).toString("base64url") })).toContain("P-256");
  });
});

describe("the address of a push service", () => {
  it("is a name on the internet with https", () => {
    for (const good of ["https://fcm.googleapis.com/fcm/send/a:b", "https://web.push.apple.com/Q", "https://updates.push.services.mozilla.com/wpush/v2/x"]) expect(addressProblem(good), good).toBeNull();
    for (const bad of ["http://push.example.com/a", "https://push.example.com:8443/a", "https://a:b@push.example.com/", "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://[::ffff:7f00:1]/", "https://localhost/", "https://localhost./", "https://router/", "file:///etc/passwd", "nothing", `https://push.example.com/${"x".repeat(2000)}`]) expect(addressProblem(bad), bad).not.toBeNull();
  });

  it("is never one in a private network, whatever its name says", async () => {
    for (const address of ["8.8.8.8", "172.32.0.1", "2607:f8b0:4005:80a::200a"]) expect(isPublic(address), address).toBe(true);
    for (const address of ["0.0.0.0", "10.1.2.3", "100.100.1.1", "127.0.0.1", "169.254.169.254", "172.20.0.1", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1", "2002:7f00:1::", "nothing"]) expect(isPublic(address), address).toBe(false);
    // The connection is refused after the name was looked up, not before: a name can change what it stands for.
    for (const all of [true, false]) expect(await new Promise((done) => publicOnly("localhost", { all }, (err) => done(err?.message)))).toBe("localhost is no server on the internet");
    await expect(post("https://localhost/", {}, Buffer.alloc(0), new AbortController().signal)).rejects.toThrow("on the internet");
    await expect(post("https://localhost.localdomain.invalid/", {}, Buffer.alloc(0), new AbortController().signal)).rejects.toThrow();
  });
});

describe("a message to a push service", () => {
  afterEach(() => void vi.restoreAllMocks());
  /** Sends one to a service on this machine, in the place of the one on the internet; what would have been asked there stays the same. */
  async function send(answer: RequestListener, signal = new AbortController().signal) {
    const service = createServer(answer).listen(0, "127.0.0.1");
    await new Promise((r) => service.once("listening", r));
    const { port } = service.address() as AddressInfo;
    const asked = vi.spyOn(https, "request").mockImplementation(((to: string, { method, headers, signal }: https.RequestOptions, done: never) => request(`http://127.0.0.1:${port}${new URL(to).pathname}`, { method, headers, signal }, done)) as never);
    try {
      return { asked, answer: await post("https://push.example.com/a/b", { ttl: "10" }, Buffer.from("sealed"), signal) };
    } finally {
      service.closeAllConnections();
      service.close();
    }
  }

  it("goes there once: to an address that was looked at, over a connection of its own, and no further", async () => {
    let paths = "";
    const { asked, answer } = await send((req, res) => {
      paths += `${req.method} ${req.url} ${req.headers.ttl} `;
      req.on("data", (body) => (paths += body));
      req.on("end", () => res.writeHead(302, { location: "/inside" }).end());
    });
    expect([answer, paths]).toEqual([{ status: 302, retryAfter: null }, "POST /a/b 10 sealed"]);
    expect(asked).toHaveBeenCalledExactlyOnceWith("https://push.example.com/a/b", expect.objectContaining({ lookup: publicOnly, agent: false }), expect.anything());
  });

  it("does not wait for the rest of an answer, and hears how long to wait", async () => {
    const endless: RequestListener = (_, res) => {
      res.writeHead(429, { "retry-after": "120" });
      const more = () => res.destroyed || (res.write("x".repeat(60_000)), setTimeout(more, 1));
      more();
    };
    expect((await send(endless)).answer).toEqual({ status: 429, retryAfter: 120 });
    const { retryAfter } = (await send((_, res) => res.writeHead(503, { "retry-after": new Date(Date.now() + 60_000).toUTCString() }).end())).answer;
    expect(retryAfter).toBeGreaterThan(50);
    await expect(send(() => {}, AbortSignal.timeout(50))).rejects.toThrow();
  });
});

let server: Running | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const PASSWORD = "correct horse battery";
const secure = { publicUrls: ["http://tjorch.lan", "https://tjorch.example.com"] };

/** A server with a push service that takes, or refuses, what it sends. */
async function start(options: Partial<ServeOptions> = {}, phones = new Map<string, Phone>()) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "tjorch-push-"));
  const got: Array<{ at: string; message: PushMessage; headers: Record<string, string> }> = [];
  const answers: Answer[] = [];
  const log: string[] = [];
  const sendPush: Post = async (to, headers, body) => {
    const answer = (await answers.shift()) ?? { status: 201, retryAfter: null };
    if (answer.status === 201) got.push({ at: to.split("/").at(-1)!, message: phones.get(to)!.read(body), headers });
    return answer;
  };
  server = await serve({ dataDir, port: 0, person: "jo", docks: directoryDocks({ first: dataDir }), agents: { a: { command: "true" } }, maxParallel: 0, holdSeconds: 0, tickMs: 20, log: (line) => void log.push(line), sendPush, ...secure, ...options });
  const { url, engine } = server;
  const operator = new TjorchClient({ url, token: server.operatorToken });
  const add = async (who: TjorchClient, name: string, host = "push.example.com") => {
    const phone = new Phone(`https://${host}/${name}`);
    phones.set(phone.endpoint, phone);
    return (await who.subscribePush({ endpoint: phone.endpoint, keys: phone.keys, label: name })).device;
  };
  /** Somebody with a password, in a browser of their own. */
  const joined = async (id: string) => {
    await operator.invite(id).then(({ link }) => fetch(`${url}/api/v1/login/invitation`, { method: "POST", headers: { "idempotency-key": id }, body: JSON.stringify({ token: link.split("=")[1], password: PASSWORD }) }));
    return login(id);
  };
  const login = async (id: string) => {
    const res = await fetch(`${url}/api/v1/login`, { method: "POST", headers: { "idempotency-key": String(Math.random()) }, body: JSON.stringify({ person: id, password: PASSWORD }) });
    const cookie = res.headers.getSetCookie().map((set) => set.split(";")[0]).join("; ");
    return new TjorchClient({ url, fetch: (to, init) => fetch(to, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie } }) });
  };
  /** What an agent does in one turn, without the agent. */
  const turn = (task: number, ending: EndTurn | null) => {
    const claim = engine.claim(task, { adapter: "generic", account: "a", cwd: "/" })!;
    if (ending) endWith(engine, claim.turn.id, ending);
    engine.endTurn(claim.turn.id, { exit: ending ? "ok" : "failed" });
  };
  const create = (by = "jo", space?: string) => engine.createTask({ goal: "Do it.", title: "The work", agent: "a", writes: [], space }, person(by));
  const ask = (by = "jo", { title = "Ship it?", space }: { title?: string; space?: string } = {}) => {
    const task = create(by, space);
    turn(task.id, { kind: "ask", notes: "n", decision: { title, background: "The background is nobody else's business.", options: [{ label: "Yes", effect: "It ships.", recommended: true }, { label: "No", effect: "It stays." }] } });
    return { task: task.id, decision: engine.activeDecision(task.id)!.id };
  };
  return { dataDir, url, engine, operator, add, join: joined, login, got, answers, log, phones, turn, create, ask };
}
const settled = () => new Promise((r) => setTimeout(r, 150));

describe("push", () => {
  it("tells a person of their question on every device of theirs, once, and the push service nothing about it", async () => {
    const { add, operator, join, got, ask, engine, phones } = await start();
    const kim = await join("kim");
    await add(kim, "kim");
    await add(operator, "phone"), await add(operator, "laptop");
    const { task, decision } = ask();
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got.map((g) => g.at).sort()).toEqual(["laptop", "phone"]);
    expect(got[0]!.message).toEqual({ kind: "question", task, decision, title: "Ship it?", space: "jo" });
    expect(got[0]!.headers).toMatchObject({ ttl: "86400", urgency: "high", "content-encoding": "aes128gcm", authorization: expect.stringMatching(/^vapid t=/), topic: expect.stringMatching(/^[\w-]{32}$/) });
    expect(got[0]!.headers.topic).not.toBe(got[1]!.headers.topic);
    engine.decisions.revise(decision, { title: "Ship it now?" }, person("jo"));
    await settled();
    expect(got).toHaveLength(2);
    expect((await operator.push()).devices).toMatchObject([{ label: "phone", sentAt: expect.any(String), problem: null }, { label: "laptop" }]);
    expect(JSON.stringify(await operator.push())).not.toContain([...phones.keys()][1]);
  });

  it("tells of a task that needs its person, and of one that is done to whoever created it", async () => {
    const { add, operator, got, turn, create, engine } = await start();
    await add(operator, "phone");
    const [failed, done, stopped] = [create(), create(), create()];
    engine.stop(stopped.id, person("jo"));
    turn(failed.id, null);
    turn(done.id, { kind: "done", result: "All is well." });
    turn(engine.createTask({ goal: "g", title: "Of a service", agent: "a", writes: [], person: "jo" }, { kind: "service", id: "s" }).id, { kind: "done", result: "Nobody waits for this." });
    await vi.waitFor(() => expect(got).toHaveLength(2));
    await settled();
    expect(got.map((g) => g.message)).toEqual([{ kind: "stuck", task: failed.id, title: "The work", space: "jo" }, { kind: "done", task: done.id, title: "The work", space: "jo" }]);
    expect(got[1]!.headers.urgency).toBe("normal");
    // Done once more after somebody wanted more: that is news.
    engine.reopen(done.id, "More.", person("jo"));
    turn(done.id, { kind: "done", result: "Still well." });
    await vi.waitFor(() => expect(got).toHaveLength(3));
  });

  it("leaves out what somebody does not want: a kind of message, or every content", async () => {
    const { add, operator, got, ask, turn, create } = await start();
    await add(operator, "phone");
    expect((await operator.setPush({ content: false })).settings).toEqual({ waiting: true, finished: true, content: false });
    const first = ask();
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]!.message).toEqual({ kind: "question", ...first });
    await operator.setPush({ waiting: false });
    ask();
    const done = create();
    turn(done.id, { kind: "done", result: "Well." });
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got[1]!.message).toEqual({ kind: "done", task: done.id });
    await operator.setPush({ finished: false });
    turn(create().id, { kind: "done", result: "Well." });
    await settled();
    expect(got).toHaveLength(2);
  });

  it("tells operators, and nobody else, when something about the server gets tight, unless that is over already", async () => {
    const { add, join, operator, got, engine } = await start();
    await add(operator, "phone");
    await add(await join("kim"), "kim");
    const memory = new Level(engine, "memory", "server.memory_high", "server.memory_ok", () => {});
    memory.set("The memory runs out.");
    const event = engine.lastEventId();
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ at: "phone", message: { kind: "warning", warning: event, title: "The memory runs out." } });
    memory.set(null);
    memory.set("For a moment only.");
    memory.set(null);
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got[1]!.message).toEqual({ kind: "warning", warning: event, gone: true });
    await settled();
    await operator.setPush({ content: false });
    memory.set("Once more.");
    await vi.waitFor(() => expect(got).toHaveLength(3));
    expect(got[2]!.message).toEqual({ kind: "warning", warning: engine.lastEventId() });
  });

  it("takes a question back that was answered elsewhere, where a browser lets it", async () => {
    const { add, operator, got, answers, ask, engine } = await start();
    await add(operator, "phone"), await add(operator, "iphone", "web.push.apple.com");
    const { task, decision } = ask();
    await vi.waitFor(() => expect(got).toHaveLength(2));
    await operator.answer([{ decision, revision: 1, option: "1" }]);
    await vi.waitFor(() => expect(got).toHaveLength(3));
    expect(got[2]).toMatchObject({ at: "phone", message: { kind: "question", task, decision, gone: true }, headers: { topic: got.find((g) => g.at === "phone")!.headers.topic } });
    expect(got[2]!.message).not.toHaveProperty("title");
    // What never left is not taken back either.
    answers.push({ status: 503, retryAfter: null }, { status: 503, retryAfter: null });
    ask();
    await vi.waitFor(() => expect(answers).toHaveLength(0));
    const second = ask("jo", { title: "And this?" });
    await settled();
    engine.close(second.task, null, person("jo"));
    await settled();
    engine.run("update push_devices set quiet_until = null");
    await vi.waitFor(() => expect(got.length).toBeGreaterThan(4));
    await settled();
    expect(got.slice(3).map((g) => g.message.title)).toEqual(["Ship it?", "Ship it?"]);
  });

  it("asks again only when an answer came to nothing, and a new person when they are asked instead", async () => {
    const { add, operator, join, got, ask, engine } = await start();
    const kim = await join("kim");
    await engine.spaces.create({ title: "Team", dock: engine.spaces.firstDock()!, members: ["jo", "kim"] }, person("jo"));
    await add(operator, "jo"), await add(kim, "kim");
    const { decision } = ask("jo", { space: "team" });
    await vi.waitFor(() => expect(got).toHaveLength(1));
    engine.decisions.revise(decision, { person: "kim" }, person("jo"));
    await vi.waitFor(() => expect(got).toHaveLength(3));
    expect(got.slice(1).map((g) => [g.at, g.message.gone ?? false, g.message.space]).sort()).toEqual([["jo", true, undefined], ["kim", false, "Team"]]);
    // As the check of a premise does it.
    engine.tx(() => {
      engine.run("update decisions set revision = revision + 1 where id = ?", decision);
      engine.emit(engine.getDecision(decision).taskId, null, { kind: "service", id: "tjorch" }, "decision.changed", { decision: { ...engine.getDecision(decision), evidence: undefined } });
    });
    await vi.waitFor(() => expect(got).toHaveLength(4));
    expect(got[3]).toMatchObject({ at: "kim", message: { decision, title: "Ship it?" } });
  });

  it("takes a question back that was answered while the message was on its way", async () => {
    const { add, operator, got, answers, ask } = await start();
    await add(operator, "phone");
    let arrive!: (answer: Answer) => void;
    answers.push(new Promise((r) => (arrive = r)) as never);
    const { decision } = ask();
    await vi.waitFor(() => expect(answers).toHaveLength(0));
    await operator.answer([{ decision, revision: 1, option: "1" }]);
    await settled();
    arrive({ status: 201, retryAfter: null });
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got.map((g) => g.message.gone ?? false)).toEqual([false, true]);
  });

  it("reminds once of a question that was put off, when it comes back by itself and is still theirs", async () => {
    const { add, operator, join, got, ask, engine } = await start();
    const kim = await join("kim");
    engine.spaces.create({ title: "Team", dock: engine.spaces.firstDock()!, members: ["jo", "kim"] }, person("jo"));
    await add(operator, "jo"), await add(kim, "kim");
    const news = () => got.filter((g) => !g.message.gone).map((g) => [g.at, g.message.title]);
    const soon = () => new Date(Date.now() + 250).toISOString();
    const { decision } = ask("jo", { space: "team" });
    await vi.waitFor(() => expect(news()).toHaveLength(1));
    for (const times of [2, 3]) {
      await operator.snooze([decision], { until: soon() });
      await vi.waitFor(() => expect(news()).toHaveLength(times));
      await settled();
      expect(news()).toHaveLength(times);
    }
    // Brought back by hand: whoever does that is there.
    await operator.snooze([decision], { until: "2099-01-01T00:00:00Z" });
    await operator.unsnooze([decision]);
    // Answered meanwhile, or no questions wanted.
    const answered = ask("jo", { title: "Answered?" });
    await vi.waitFor(() => expect(news()).toHaveLength(4));
    await operator.snooze([answered.decision], { until: soon() });
    await operator.answer([{ decision: answered.decision, revision: 1, option: "1" }]);
    await operator.setPush({ waiting: false });
    await operator.snooze([decision], { until: soon() });
    await settled(), await settled(), await settled();
    expect(engine.getDecision(decision).state).toBe("open");
    await operator.setPush({ waiting: true });
    expect(news()).toHaveLength(4);
    // Handed over meanwhile: the new person hears of it for the first time, and the one before nothing more.
    await operator.snooze([decision], { until: soon() });
    engine.decisions.revise(decision, { person: "kim" }, person("jo"));
    await vi.waitFor(() => expect(news().slice(4)).toEqual([["kim", "Ship it?"]]));
    await settled();
    expect(news()).toHaveLength(5);
  });

  it("looks at the moment of sending whether somebody may still know it", async () => {
    const { add, join, got, answers, ask, engine } = await start();
    const kim = await join("kim");
    engine.spaces.create({ title: "Team", dock: engine.spaces.firstDock()!, members: ["jo", "kim"] }, person("jo"));
    await add(kim, "kim");
    answers.push({ status: 503, retryAfter: null });
    ask("kim", { space: "team" });
    await vi.waitFor(() => expect(answers).toHaveLength(0));
    await settled();
    engine.run("delete from space_members where space_id = 'team' and person = 'kim'");
    engine.run("update push_devices set quiet_until = null");
    await settled();
    expect(got.map((g) => g.message.title)).not.toContain("Ship it?");
  });

  it("tries again what did not get through, not what was refused, and forgets a browser that is gone", async () => {
    const { add, operator, got, answers, ask, engine, log } = await start();
    await add(operator, "phone");
    const quiet = () => (Date.parse(engine.one("select quiet_until q from push_devices")!.q as string) - Date.now()) / 1000;
    answers.push({ status: 429, retryAfter: 600 });
    ask();
    await vi.waitFor(async () => expect((await operator.push()).devices[0]!.problem).toBe("the push service answered 429"));
    expect(quiet()).toBeGreaterThan(590);
    ask("jo", { title: "Another?" });
    await settled();
    expect(got).toEqual([]);
    engine.run("update push_devices set quiet_until = null");
    await vi.waitFor(() => expect(got.map((g) => g.message.title)).toEqual(["Ship it?", "Another?"]));
    expect((await operator.push()).devices[0]!.problem).toBeNull();
    // Older than a day is no news any more.
    answers.push({ status: 500, retryAfter: null });
    ask("jo", { title: "Old?" });
    await vi.waitFor(() => expect(answers).toHaveLength(0));
    await settled();
    engine.run("update push_notes set at = '2020-01-01T00:00:00.000Z' where state = 'queued'");
    engine.run("update push_devices set quiet_until = null");
    answers.push({ status: 400, retryAfter: null });
    ask("jo", { title: "Refused?" });
    await vi.waitFor(async () => expect((await operator.push()).devices[0]!.problem).toBe("the push service answered 400"));
    ask("jo", { title: "Next?" });
    await vi.waitFor(() => expect(got).toHaveLength(3));
    expect(got[2]!.message.title).toBe("Next?");
    answers.push({ status: 410, retryAfter: null });
    ask();
    await vi.waitFor(async () => expect((await operator.push()).devices).toEqual([]));
    expect(log.filter((line) => line.startsWith("push:"))).toHaveLength(3);
    expect(log.join()).not.toContain("https://push");
  });

  it("loses nothing with a restart and sends nothing twice", async () => {
    const first = await start();
    await first.add(first.operator, "phone");
    first.ask();
    await vi.waitFor(() => expect(first.got).toHaveLength(1));
    first.answers.push({ status: 503, retryAfter: null });
    first.ask("jo", { title: "Waiting?" });
    await vi.waitFor(() => expect(first.answers).toHaveLength(0));
    await settled();
    await server!.close();
    const second = await start({ dataDir: first.dataDir }, first.phones);
    await settled();
    expect(second.got).toEqual([]);
    second.engine.run("update push_devices set quiet_until = null");
    await vi.waitFor(() => expect(second.got.map((g) => g.message.title)).toEqual(["Waiting?"]));
    await settled();
    expect(second.got).toHaveLength(1);
  });

  it("holds up nothing when a push service does not answer, and is sent after the next start if the server stops meanwhile", async () => {
    const asked: string[] = [];
    const never: Post = (to, _headers, _body, signal) => (asked.push(to), new Promise((_, failed) => signal.addEventListener("abort", () => failed(signal.reason as Error))));
    const { add, operator, ask, dataDir, phones } = await start({ sendPush: never });
    await add(operator, "phone"), await add(operator, "laptop");
    ask();
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    const began = Date.now();
    ask("jo", { title: "Another?" });
    await operator.status();
    await server!.close();
    expect(Date.now() - began).toBeLessThan(2000);
    const again = await start({ dataDir }, phones);
    await vi.waitFor(() => expect(again.got.map((g) => g.message.title).sort()).toEqual(["Another?", "Another?", "Ship it?", "Ship it?"]));
  });

  it("ends with the login it was turned on in, and with the person", async () => {
    const { add, operator, join, login, engine } = await start();
    const phone = await join("kim");
    const laptop = await login("kim");
    const names = async (who: TjorchClient) => (await who.push()).devices.map((d) => d.label);
    await add(phone, "phone"), await add(laptop, "laptop");
    expect(await names(laptop)).toEqual(["phone", "laptop"]);
    await phone.logOut();
    expect(await names(laptop)).toEqual(["laptop"]);
    await add(await login("kim"), "tablet");
    expect(await names(laptop)).toEqual(["laptop", "tablet"]);
    await laptop.changePassword(PASSWORD, `${PASSWORD} two`);
    expect(engine.all("select * from push_devices")).toEqual([]);
    await add(operator, "of the operator");
    engine.run("insert into push_devices (person, endpoint, p256dh, auth, label, created_at) values ('kim', 'https://push.example.com/k', '', '', 'k', '')");
    await operator.setPush({ content: false });
    engine.run("insert into push_settings values ('kim', 1, 1, 0)");
    await operator.removePerson("kim");
    expect([await names(operator), engine.all("select person from push_settings")]).toEqual([["of the operator"], [{ person: "jo" }]]);
    await operator.logOut(true);
    expect(await names(operator)).toEqual([]);
  });

  it("belongs to one person per browser, and nobody touches the devices of others", async () => {
    const { add, operator, join, got, phones } = await start();
    const kim = await join("kim");
    const [mine, theirs] = [await add(operator, "mine"), await add(kim, "theirs")];
    await expect(kim.testPush(mine)).rejects.toMatchObject({ status: 404 });
    expect((await kim.removePush(mine)).devices).toHaveLength(1);
    expect((await operator.push()).devices).toHaveLength(1);
    expect((await operator.testPush(mine)).devices).toHaveLength(1);
    expect(got).toMatchObject([{ at: "mine", message: { kind: "test" } }]);
    // The same browser, after somebody else has logged in there.
    const phone = phones.get("https://push.example.com/theirs")!;
    const { device } = await operator.subscribePush({ endpoint: phone.endpoint, keys: phone.keys, label: "now mine" });
    expect((await kim.push()).devices).toEqual([]);
    // The browser has a new address, and stays the device it was, unless it was removed.
    const next = new Phone("https://push.example.com/next");
    const change = { endpoint: next.endpoint, keys: next.keys, label: "now mine", replaces: phone.endpoint };
    expect(await operator.subscribePush({ ...change, label: undefined })).toEqual({ device });
    expect(await operator.subscribePush(change)).toEqual({ device }); // the page says it once more after the service worker
    await expect(operator.subscribePush({ endpoint: "https://push.example.com/other", keys: next.keys })).rejects.toThrow("label is missing");
    await expect(kim.subscribePush({ ...change, replaces: "https://push.example.com/next" })).rejects.toMatchObject({ status: 404 });
    await operator.removePush(device);
    await expect(operator.subscribePush({ ...change, replaces: next.endpoint })).rejects.toMatchObject({ status: 404 });
    expect(theirs).not.toBe(device);
  });

  it("refuses addresses that are none, browsers without keys, and more devices than anybody has", async () => {
    const { add, operator, answers } = await start();
    const phone = new Phone("https://192.168.1.1/admin");
    await expect(operator.subscribePush({ endpoint: phone.endpoint, keys: phone.keys, label: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(operator.subscribePush({ endpoint: "https://push.example.com/a", keys: { p256dh: "", auth: "" }, label: "x" })).rejects.toMatchObject({ status: 400 });
    for (let i = 0; i < 20; i++) await add(operator, `d${i}`);
    await expect(add(operator, "one more")).rejects.toMatchObject({ status: 409 });
    const [device] = (await operator.push()).devices;
    answers.push({ status: 403, retryAfter: null });
    await expect(operator.testPush(device!.id)).rejects.toThrow("the push service answered 403");
    expect((await operator.push()).devices[0]).toMatchObject({ problem: "the push service answered 403" });
  });

  it("needs a public https address, and says so", async () => {
    const { add, operator, dataDir, ask, engine } = await start({ publicUrls: ["http://tjorch.lan"] });
    expect(await operator.push()).toMatchObject({ address: null, key: null, devices: [] });
    await expect(add(operator, "phone")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("publicUrls") });
    ask();
    await settled();
    expect(existsSync(join(dataDir, "push-key"))).toBe(false);
    expect(engine.all("select * from push_notes")).toEqual([]);
  });

  it("has a key of its own, for nobody else to read and in no copy of the database", async () => {
    const { add, operator, dataDir } = await start();
    const { key, address } = await operator.push();
    expect(address).toBe("https://tjorch.example.com");
    const file = join(dataDir, "push-key");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await add(operator, "phone");
    const copy = join(dataDir, "copy.db");
    await copyDbFile(join(dataDir, "tjorch.db"), copy);
    const secret = readFileSync(file, "utf8").split("\n")[1]!;
    expect(readFileSync(copy).includes(secret)).toBe(false);
    await server!.close();
    const again = await start({ dataDir });
    expect(await again.operator.push()).toMatchObject({ key, devices: [{ label: "phone" }] });
    await server!.close();
    // Without the key nobody can reach the browsers that were added with it.
    writeFileSync(file, "");
    const broken = await start({ dataDir });
    await expect(broken.operator.push()).rejects.toThrow("Delete it");
    await server!.close();
    rmSync(file);
    const fresh = await start({ dataDir });
    const state = await fresh.operator.push();
    expect([state.key === key, state.devices]).toEqual([false, []]);
  });
});
