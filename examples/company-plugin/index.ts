// The private plugin of an invented company, Larkfield Bikes. It uses every part of the contract; yours needs
// one or two. docs/plugins.md explains the parts with the code below.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Decision, TjorchPlugin } from "@tjorch/plugin-api";

/** What the company's own service answers. */
interface Release {
  live: boolean;
  error: string | null;
}
interface News {
  alerts: Array<{ id: string; site: string; text: string }>;
  released: string[];
  replies: Array<{ person: string; decision: number; revision: number; text: string }>;
  messages: Array<{ id: string; person: string; task: number; text: string; urgent: boolean }>;
  cancelled: Array<{ person: string; task: number; reason: string }>;
}

export default {
  name: "larkfield",
  apiVersion: 2,
  register(api) {
    const { url, token, chat, proxySecret } = api.config as { url: string; token: string; chat: string; proxySecret?: string };
    const ask = async <T>(path: string): Promise<T> => {
      const res = await fetch(url + path, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${path} answered ${res.status}`);
      return (await res.json()) as T;
    };

    // tjorch turn wait "release 2.4" --check larkfield:release --arg version=2.4 --until +2h
    api.checks.register("release", {
      intervalSeconds: 60,
      async poll({ version }) {
        const release = await ask<Release>(`/releases/${version}`);
        return { done: release.live || release.error !== null, evidence: release };
      },
    });

    api.onEvent(async (event) => {
      if (event.kind !== "decision.asked") return;
      const { title, person } = event.payload.decision as Decision;
      const res = await fetch(chat, { method: "POST", body: JSON.stringify({ to: person, text: title, key: event.id }) });
      if (!res.ok) throw new Error(`the chat answered ${res.status}`);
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
      for (const { id, site, text } of news.alerts) api.automations.event("alert", { key: id, payload: { site, text } });
      for (const version of news.released) api.checks.signal("release", { version });
      // The chat service has verified who wrote. Only then may a plugin act as a person.
      for (const { person, decision, revision, text } of news.replies) api.as(person).answer([{ decision, revision, text }]);
      for (const { id, person, task, text, urgent } of news.messages) api.once(`message-${id}`, () => api.as(person).message(task, text, { wake: urgent }));
      for (const { person, task, reason } of news.cancelled) if (!api.tasks.get(task).finishedAt) api.as(person).close(task, reason, "close");
    };
    const tryToLook = () => void look().catch((err: Error) => api.log(`no news: ${err.message}`));
    const timer = setInterval(tryToLook, 60_000);
    api.onStop(() => clearInterval(timer));
    tryToLook();

    api.accounts.register(({ task, candidates }) => (task.space === "workshop" && candidates.includes("workshop") ? { account: "workshop" } : null));

    api.agents.register("larkfield", { command: "larkfield-agent", args: ["--headless"], login: "larkfield-agent login", loginCheck: ["whoami"] });

    if (proxySecret) {
      api.identity.register(({ headers }) => {
        const user = String(headers["x-larkfield-user"] ?? "");
        const given = Buffer.from(String(headers["x-larkfield-signature"] ?? ""), "hex");
        const right = createHmac("sha256", proxySecret).update(user).digest();
        return given.length === right.length && timingSafeEqual(given, right) ? { kind: "person", id: user } : null;
      });
    }
  },
} satisfies TjorchPlugin;
