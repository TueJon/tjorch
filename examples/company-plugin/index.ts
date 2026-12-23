// The private plugin of an invented company, Larkfield Bikes. It uses every part of the contract; yours needs
// one or two. docs/plugins.md explains the parts with the code below.
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Decision, TjorchPlugin } from "@tjorch/plugin-api";

/** What the company's own service answers. */
interface Release {
  live: boolean;
  error: string | null;
}
interface Alert {
  id: string;
  site: string;
  text: string;
}
interface News {
  released: string[];
  replies: Array<{ person: string; decision: number; revision: number; text: string }>;
  messages: Array<{ id: string; person: string; task: number; text: string; urgent: boolean }>;
  regretted: Array<{ person: string; decision: number; revision: number }>;
  cancelled: Array<{ person: string; task: number; reason: string }>;
}
interface Settings {
  url: string;
  token: string;
  chat: string;
  /** Who may know what the company's service says. */
  spaces: string[];
  proxySecret?: string;
}

/** Whether a signature is that of somebody who knows the secret. */
function signed(content: string | Buffer, secret: string, signature: unknown): boolean {
  const given = Buffer.from(String(signature ?? ""), "hex");
  const right = createHmac("sha256", secret).update(content).digest();
  return given.length === right.length && timingSafeEqual(given, right);
}

export default {
  name: "larkfield",
  apiVersion: 2,
  register(api) {
    const { url, token, chat, spaces, proxySecret } = api.config as unknown as Settings;
    const ask = async <T>(path: string): Promise<T> => {
      const res = await fetch(url + path, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${path} answered ${res.status}`);
      return (await res.json()) as T;
    };

    // tjorch turn wait "release 2.4" --check larkfield:release --arg version=2.4 --until +2h
    api.checks.register("release", {
      spaces,
      intervalSeconds: 60,
      validate({ version }) {
        if (!/^\d+\.\d+$/.test(String(version))) throw new Error("it needs version, two numbers such as 2.4");
      },
      async poll({ version }) {
        const release = await ask<Release>(`/releases/${version}`);
        return { done: release.live || release.error !== null, evidence: release };
      },
    });

    const file = join(api.dataDir, "muted.json");
    const muted = new Set<string>(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);

    api.onEvent(async (event) => {
      if (event.kind !== "decision.asked") return;
      const { title, person } = event.payload.decision as Decision;
      if (muted.has(person)) return;
      const link = api.publicUrl && `${api.publicUrl}/#/task/${event.taskId}`;
      const res = await fetch(chat, { method: "POST", body: JSON.stringify({ to: person, text: title, link, key: event.id }) });
      if (!res.ok) throw new Error(`the chat answered ${res.status}`);
    });

    // https://tjorch.example.com/plugins/larkfield/
    api.http.register(({ method, by }) => {
      if (method === "POST") {
        if (!muted.delete(by.id)) muted.add(by.id);
        writeFileSync(file, JSON.stringify([...muted]));
      }
      const [now, change] = muted.has(by.id) ? ["do not come", "Send them"] : ["come", "Stop that"];
      return {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `<!doctype html><title>Chat</title><p>Your questions ${now} to the chat.</p><form method="post"><button>${change}</button></form>`,
      };
    });

    api.onEvent((event) => {
      if (event.kind !== "task.done") return;
      const { id, title, project, person, space } = api.tasks.get(event.taskId!);
      if (project !== "website") return;
      api.once(`translate-${event.id}`, () => {
        const task = api.tasks.create({ goal: `Task ${id}, "${title}", has changed the website. Bring the German pages up to date.`, person, space, writes: [] });
        api.tasks.link(task.id, { kind: "larkfield_change", id: String(id), title });
      });
    });

    api.onEvent((event) => {
      if (event.kind !== "turn.ended" || event.payload.exit !== "failed") return;
      const { id, agent } = api.tasks.get(event.taskId!);
      // Not if TJorch goes on by itself, a person was faster, or this agent has failed, too.
      if (api.tasks.wait(id)?.kind !== "person" || agent === "larkfield") return;
      api.once(`other-agent-${event.id}`, () => {
        api.tasks.assign(id, { agent: "larkfield" });
        api.tasks.restart(id);
      });
    });

    const look = async () => {
      const news = await ask<News>("/news");
      if (api.automations.listeners().some(({ name }) => name === "alert")) {
        for (const { id, site, text } of await ask<Alert[]>("/alerts")) api.automations.event("alert", { key: id, payload: { site, text }, spaces });
      }
      for (const version of news.released) api.checks.signal("release", { version });
      // The chat service has verified who wrote. Only then may a plugin act as a person.
      for (const { person, decision, revision, text } of news.replies) api.as(person).answer([{ decision, revision, text }]);
      for (const { person, decision, revision } of news.regretted) api.as(person).takeBack([{ decision, revision }]);
      for (const { id, person, task, text, urgent } of news.messages) api.once(`message-${id}`, () => api.as(person).message(task, text, { wake: urgent }));
      for (const { person, task, reason } of news.cancelled) if (!api.tasks.get(task).finishedAt) api.as(person).close(task, reason, "close");
      for (const { space, reference } of api.references.list("larkfield_release")) {
        if (!spaces.includes(space)) continue;
        const { live, error } = await ask<Release>(`/releases/${encodeURIComponent(reference.id)}`);
        api.tasks.updateReference({ ...reference, state: live ? "live" : "planned", details: { checks: error ? "failed" : "ok" } }, [space]);
      }
    };
    const tryToLook = () => void look().catch((err: Error) => api.log(`no news: ${err.message}`));
    const timer = setInterval(tryToLook, 60_000);
    api.onStop(() => clearInterval(timer));
    tryToLook();
    // The service calls when there is something new.
    api.http.webhook("news", ({ headers, body }) => {
      if (!signed(body, token, headers["x-larkfield-signature"])) return { status: 401, body: "the signature is wrong" };
      tryToLook();
      return { status: 202 };
    });

    api.accounts.register(({ task, candidates }) => (task.space === "workshop" && candidates.includes("workshop") ? { account: "workshop" } : null));

    api.agents.register("larkfield", { command: "larkfield-agent", args: ["--headless"], login: "larkfield-agent login", loginCheck: ["whoami"] });

    if (proxySecret) {
      api.identity.register(({ headers }) => {
        const user = String(headers["x-larkfield-user"] ?? "");
        return signed(user, proxySecret, headers["x-larkfield-signature"]) ? { kind: "person", id: user } : null;
      });
    }
  },
} satisfies TjorchPlugin;
