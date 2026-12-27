// tjorch web UI. No framework, no build step: hash routes, fetch, and a small element helper.

const app = document.getElementById("app");
const TOKEN_KEY = "tjorch.token";

// The operator token and invitations arrive once in the URL fragment, which no server or proxy sees.
let invitation = /[#&]invitation=([\w-]+)/.exec(location.hash)?.[1] ?? null;
if (invitation) history.replaceState(null, "", location.pathname + "#/");
const fromHash = /[#&]token=([^&]+)/.exec(location.hash);
if (fromHash) {
  localStorage.setItem(TOKEN_KEY, decodeURIComponent(fromHash[1]));
  history.replaceState(null, "", location.pathname + "#/");
}

/** h("div", { class: "x", onclick }, child, "text") — text is always inserted as text, never HTML. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === false || value == null) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), (event) => run(value, event));
    else if (key === "class") el.className = value;
    else if (key in el && key !== "list") el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === false || child == null) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

/** Tells what was refused, where it is seen wherever the page is scrolled to; it stays until the next click. */
const say = (text) => (document.getElementById("said").textContent = text);

/** What a button or form does. Nothing is refused in silence, and nothing is sent twice by a second click. */
async function run(handler, event) {
  const button = event.type === "submit" ? event.submitter : event.type === "click" ? event.currentTarget : null;
  if (event.type === "submit") event.preventDefault();
  if (button?.ariaBusy === "true") return;
  if (button) say("");
  try {
    const done = handler(event);
    if (!(done instanceof Promise)) return;
    if (button) button.ariaBusy = "true"; // not disabled, which would take the focus away
    await done;
  } catch (err) {
    say(err.unauthorized ? "You are not logged in any more." : err.message);
    if (err.unauthorized) await render();
  } finally {
    if (button) button.ariaBusy = null;
  }
}

/** How far a thing outside is: "open, checks failed, changes requested". */
const standing = ({ state, details }) => [state, details?.draft && "draft", details?.checks && `checks ${details.checks}`, details?.review && `review ${details.review.replace("_", " ")}`].filter(Boolean).join(", ");

/** A field with its name above it. */
const field = (name, input) => h("label", null, name, input);

/** Calls the API v1. Every write carries a request key, so a repeated request has its effect once. */
async function api(method, path, body) {
  // Without that, whoever is on the way could read the password and the login.
  if (method !== "GET" && !window.isSecureContext) throw new Error("This needs an address with https://, or localhost on the machine tjorch runs on.");
  const headers = { "content-type": "application/json" };
  const token = localStorage.getItem(TOKEN_KEY); // none behind a login of its own
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== "GET") headers["idempotency-key"] = crypto.randomUUID();
  let res;
  for (const wait of [500, 2000, 0]) {
    res = await fetch(`/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status !== 503 || !wait) break; // 503: another program is writing to the database, and nothing was changed
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  if (res.status === 401 && path !== "/login") localStorage.removeItem(TOKEN_KEY); // a token that is not the right one any more
  if (res.status === 401) throw Object.assign(new Error("unauthorized"), { unauthorized: true });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { code: data.code });
  return data;
}

const NEEDS = { decision: "needs your decision", person: "needs you", takeover: "taken over" };
function stateLabel(task, wait) {
  if (task.state !== "waiting" || !wait) return task.state;
  return NEEDS[wait.kind] ?? { time: "waiting for a time", task: `waiting for task ${wait.forTask}`, children: "waiting for children", check: `waiting for ${wait.check?.name}` }[wait.kind];
}
function badge(task, wait) {
  const needs = task.state === "waiting" && wait && wait.kind in NEEDS;
  return h("span", { class: `badge ${needs ? "needs" : task.state}` }, stateLabel(task, wait));
}
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};

/** The machine of a space or runner in words, as soon as there are two. */
const onMachine = (runners, at) => (runners.length > 1 ? ` on ${runners.find((r) => r.id === at || r.spaces.includes(at))?.name ?? "a machine without spaces"}` : "");
const lastHeard = ({ name, seenAt }) => (seenAt ? `last heard of ${name} ${ago(seenAt)}` : `${name} has not connected so far`);

// ---------------------------------------------------------------- views

let meta = null;
async function getMeta() {
  if (!meta) {
    const [status, { spaces }] = await Promise.all([api("GET", "/status"), api("GET", "/spaces")]);
    meta = { agents: [...new Set(status.agents.map((a) => a.name))], spaces: spaces.map((s) => ({ ...s, title: s.title + onMachine(status.runners, s.runner) })) };
  }
  return meta;
}

async function tasksView() {
  const [{ items: tasks, next }, { items: finished }, { pause, blocked, accounts, warnings, runners }, { you, kind }] = await Promise.all([api("GET", "/tasks?limit=200"), api("GET", "/tasks?state=done,closed&limit=30"), api("GET", "/status"), api("GET", "/login")]);
  const groups = [
    ["Needs you", tasks.filter((t) => t.state === "waiting" && t.wait && t.wait.kind in NEEDS)],
    ["Running", tasks.filter((t) => t.state === "running")],
    ["Queued", tasks.filter((t) => t.state === "queued")],
    ["Waiting", tasks.filter((t) => t.state === "waiting" && !(t.wait && t.wait.kind in NEEDS))],
    ["Finished lately", finished],
  ].filter(([, list]) => list.length);
  const me = h("div", { class: "actions" }, h("span", { class: "meta" }, `You are ${you.id}`), you.operator && h("a", { class: "button", href: "#/storage" }, "Storage"), kind === "password" && h("a", { class: "button", href: "#/password" }, "Change password"), kind !== "request" && h("a", { class: "button", href: "#/logins" }, "Logins"), h("button", { onclick: () => signOut(false) }, "Sign out"), h("button", { onclick: () => signOut(true) }, "Sign out everywhere"));
  const missing = !runners.length && (await firstMachine(you));
  if (runners.length) pairing = null;
  if (!groups.length && !pause && !blocked) {
    return h("div", null, warnings.map(warningBar), accounts.map((a) => accountBar(a, runners)), missing || h("div", { class: "panel empty" }, "No tasks yet. ", h("a", { href: "#/new" }, "Create the first one"), "."), me);
  }
  return h(
    "div",
    null,
    blocked && h("div", { class: "needs-box" }, h("strong", null, "No turn starts"), h("div", { class: "text" }, blocked)),
    missing,
    warnings.map(warningBar),
    pauseBar(pause),
    accounts.map((a) => accountBar(a, runners)),
    next && h("div", { class: "meta" }, "Only the latest 200 unfinished tasks are shown."),
    groups.map(([title, list]) => [
      h("h2", null, `${title} · ${list.length}`),
      h("div", { class: "panel" }, list.map((t) => taskRow(t, t.wait, runners))),
    ]),
    me,
  );
}

/** The code for the first machine, or why there is none. It is kept, since this page is drawn anew every few seconds. */
let pairing = null;
const invite = () => (pairing = api("POST", "/runners/invite", {}).catch((err) => ({ error: err.message })));

/** What is to be done as long as there is nobody who could work. */
async function firstMachine(you) {
  if (!you.operator) return h("div", { class: "panel box" }, h("strong", null, "No agents work for you so far"), h("div", { class: "text" }, "An operator of this server lets a machine with agents in, or makes you a member of a space."));
  const { address, code, until, error } = await (pairing ?? invite());
  return h("div", { class: "panel box" }, h("h1", null, "Let the first machine in"),
    h("p", null, "This server has no agents of its own. Install tjorch on the machine they are to work on, and type there:"),
    error ? h("div", { class: "error" }, error) : [h("code", { class: "text" }, `tjorch runner pair ${address} ${code}`), h("p", { class: "meta" }, `The code is good once, until ${new Date(until).toLocaleTimeString()}. Whoever has it can let a machine in. With --service behind it, the agents are there whenever that machine is on.`)],
    h("div", { class: "actions" }, h("button", { onclick: async () => (await invite(), render()) }, "New code")));
}

/** Everything can be paused; while it is, that has to be the first thing one sees. */
function pauseBar(pause) {
  if (!pause) return h("div", { class: "actions" }, h("button", { onclick: async () => {
    const reason = prompt("Nothing will start until you lift the pause. Why?");
    if (reason) (await api("POST", "/pause", { reason }), render());
  } }, "Pause everything"));
  return h("div", { class: "needs-box" }, h("strong", null, `Paused by ${pause.by.id}: ${pause.reason}`), h("div", { class: "text" }, "Running turns go on, no new one starts."),
    h("div", { class: "options" }, h("button", { class: "primary", onclick: async () => (await api("POST", "/unpause", { of: pause.by.id }), render()) }, "Let turns start again")));
}

/** Something about the server gets tight, which only operators are told, or a machine is missing. */
const warningBar = ({ kind, text, since }) => h("div", { class: "needs-box" }, h("strong", null, { storage: "The storage fills up", disk: "The disk fills up", memory: "The memory runs out", ended: "The server ran out of memory", runner: "A machine is missing" }[kind]),
  h("div", { class: "text" }, text), h("div", { class: "options" }, h("span", { class: "meta" }, kind === "runner" ? `last heard of ${ago(since)}` : ago(since)), (kind === "storage" || kind === "disk") && h("a", { class: "button", href: "#/storage" }, "What takes the room")));

/** What holds an account holds every task on it. One that does not work needs a person; a used-up quota starts anew by itself. */
function accountBar({ runner, name, trouble, heldUntil, quotas }, runners) {
  const full = quotas.find((q) => q.used >= 1);
  if (!trouble && !heldUntil && !full) return null;
  const release = h("button", { class: trouble ? "primary" : "", onclick: async () => (await api("POST", "/accounts/release", { account: name, runner }), render()) }, trouble ? "Try again" : "There is more quota: use it again");
  const end = heldUntil ?? full?.resetAt;
  const until = end && new Date(end).toLocaleString();
  const account = name + onMachine(runners, runner);
  return h("div", { class: trouble ? "needs-box" : "panel box" }, h("strong", null, trouble ? `The account ${account} does not work` : `The quota of the account ${account} is used up${until ? ` until ${until}` : ""}`),
    trouble && h("div", { class: "text" }, `${trouble.text}\nSince ${ago(trouble.since)}. Its tasks stay in the queue; ${until ? `one turn tries again at ${until}` : "one turn tries it now"}.`),
    h("div", { class: "options" }, release));
}

function taskRow(task, wait, runners) {
  const machine = task.state === "running" && runners.find((r) => r.spaces.includes(task.space) && !r.connected);
  const sub = machine ? lastHeard(machine) : task.state === "waiting" && wait ? (wait.reason) : task.state === "done" ? task.result : task.closed ? task.closed.reason : task.blocked ?? ago(task.updatedAt);
  return h("a", { class: "row", href: `#/task/${task.id}` }, h("span", { class: "id" }, `#${task.id}`), h("span", { class: "title" }, task.title), h("span", { class: "sub" }, [onMachine(task.finishedAt ? [] : runners, task.space).trim(), sub].filter(Boolean).join(" · ")), badge(task, wait));
}

async function taskView(id) {
  const [{ task, wait, decision, locks, references, attachments, turns: { items: turns, next: moreTurns }, children: { items: children, next: moreChildren }, messages: { items: messages }, session }, { runners }] = await Promise.all([api("GET", `/tasks/${id}`), api("GET", "/status")]);
  const away = !task.finishedAt && runners.find((r) => r.spaces.includes(task.space) && !r.connected);
  const act = (path, body) => async () => {
    await api("POST", `/tasks/${id}/${path}`, body ?? {});
    render();
  };
  const sessionAct = (path, body) => async () => {
    await api("POST", `/sessions/${session.id}/${path}`, body ?? {});
    render();
  };
  /** `key` tells what is typed there: the words around it may change while somebody is typing. */
  const textForm = (key, placeholder, label, send) => {
    const input = h("input", { "data-key": key, placeholder, "aria-label": placeholder, required: true });
    return h(
      "form",
      {
        class: "inline",
        onsubmit: async () => {
          await send(input.value);
          input.value = "";
          await render();
        },
      },
      input,
      h("button", { class: "primary" }, label),
    );
  };

  /** Ends the task without a result, with one question about all that was created from it. */
  const endTask = async (send) => {
    await send({}).catch((err) => {
      if (err.code !== "unfinished_children") throw err;
      return send({ children: confirm(`${err.message}\n\nOK closes them too, Cancel lets them go on.`) ? "close" : "keep" });
    });
    render();
  };
  const closeTask = () => confirm("Close this task without a result?") && endTask((more) => api("POST", `/tasks/${id}/close`, more));

  let needs = null;
  if (decision) {
    const d = decision;
    // The answer names the revision that is on screen; if the decision changed meanwhile, the server says so.
    const answer = async (given) => {
      const { results } = await api("POST", "/decisions/answers", { answers: [{ decision: d.id, revision: d.revision, ...given }] });
      if (results[0].result === "changed") alert("The question changed while you were reading it. Please look again.");
    };
    needs = h(
      "div",
      { class: "needs-box", "data-key": `decision ${d.id}` },
      d.changed && h("div", { class: "text" }, `You had answered this. Then something changed: ${JSON.stringify(d.changed.evidence)}`),
      h("strong", null, d.title),
      h("div", { class: "text" }, d.background),
      d.earlier && h("div", { class: "text" }, `The same was asked before. ${d.earlier.by.id} said ${ago(d.earlier.at)}: ${d.earlier.answer}`),
      d.details && fold("Details", d.details),
      d.evidence && evidenceBlock(d.evidence),
      d.answer
        ? [
            h("div", { class: "text" }, `Answered${d.answer.reject ? ": rejected" : ""}. It takes effect at ${new Date(d.answer.effectiveAt).toLocaleTimeString()}.`),
            h("div", { class: "options" }, h("button", { onclick: async () => (await api("POST", "/decisions/answers/take-back", { answers: [{ decision: d.id, revision: d.revision }] }), render()) }, "Take it back")),
          ]
        : [
            d.options.map((o) => h("div", { class: "options" }, h("button", { class: o.recommended ? "primary" : "", onclick: async () => (await answer({ option: o.id }), render()) }, o.recommended ? `${o.label} (recommended)` : o.label), h("span", null, o.effect))),
            textForm("answer", d.options.length ? "Or answer in your own words" : "Your answer", "Answer", (text) => answer({ text })),
            h("div", { class: "options" }, h("button", { class: "danger", onclick: () => endTask((more) => answer({ reject: true, ...more })) }, "Reject: do not do this")),
          ],
    );
  } else if (task.state === "waiting" && wait?.kind === "takeover") {
    needs = h(
      "div",
      { class: "needs-box" },
      h("strong", null, wait.reason),
      h("div", { class: "text" }, "Open the terminal with ", h("code", null, `tjorch session attach ${task.id}`), ". The agent continues only after you hand the session back."),
      textForm("handback", "What did you do, and what comes next?", "Hand back", (note) => api("POST", `/sessions/${session.id}/handback`, { note })),
    );
  } else if (task.state === "waiting" && wait?.kind === "person") {
    needs = h(
      "div",
      { class: "needs-box" },
      h("strong", null, "This task is waiting for you"),
      h("div", { class: "text" }, wait.reason),
      rawOf(turns[0]),
      textForm("message", "Tell the agent what to do next", "Send and resume", (text) => api("POST", `/tasks/${id}/messages`, { text })),
    );
  } else if (task.state === "waiting" && wait) {
    needs = h("div", { class: "panel box" }, h("strong", null, stateLabel(task, wait)), h("div", { class: "text" }, wait.reason), h("div", { class: "text" }, `Waits for ${wait.sentence}, since ${ago(wait.createdAt)}.`));
  }

  return h(
    "div",
    null,
    h("h1", null, `#${task.id} ${task.title}`),
    h("div", { class: "meta" }, badge(task, wait), h("span", null, `agent ${task.agent}`), h("span", null, `space ${task.space}${onMachine(runners, task.space)}`), task.parentId && h("a", { href: `#/task/${task.parentId}` }, `child of #${task.parentId}`), h("span", null, `updated ${ago(task.updatedAt)}`)),
    away && h("div", { class: "panel box" }, h("strong", null, `The machine ${away.name} is not connected`), h("div", { class: "text" }, `${away.seenAt ? `Last heard of ${ago(away.seenAt)}. ` : ""}What you do here counts at once; ${task.state === "running" ? "the agent hears of it" : "the task goes on"} when the machine is back. What the agent has printed lies there.`)),
    needs,
    task.result && h("div", { class: "panel box" }, h("strong", null, task.result.split("\n")[0]), task.result.includes("\n") && fold("Details", task.result.split("\n").slice(1).join("\n").trim())),
    h(
      "div",
      { class: "actions" },
      task.state === "running" && h("button", { class: "danger", onclick: act("stop") }, "Stop turn"),
      task.state === "queued" && h("button", { onclick: act("stop") }, "Take out of the queue"),
      !task.finishedAt && wait?.kind !== "takeover" && h("button", { onclick: act("restart") }, "Restart with an empty context"),
      !task.finishedAt && wait?.kind !== "takeover" && h("button", { class: "danger", onclick: closeTask }, "Close"),
      task.state === "waiting" && wait && !(wait.kind in NEEDS) && h("button", { onclick: act("resume") }, "Resume now"),
      !task.finishedAt && session?.nativeId && wait?.kind !== "takeover" && h("button", { onclick: sessionAct("takeover", { when: task.state === "running" ? "after_turn" : "now" }) }, task.state === "running" ? "Take over after this turn" : "Take over"),
      !task.finishedAt && h("button", { onclick: act("urgent", { urgent: !task.urgent }) }, task.urgent ? "Not urgent" : "Urgent"),
    ),
    !task.finishedAt && !(task.state === "waiting" && wait?.kind === "person") && textForm("message", decision ? "Send a message to the agent. It is no answer: it is read once the question is answered" : "Send a message to the agent", "Send", (text) => api("POST", `/tasks/${id}/messages`, { text })),
    task.finishedAt && textForm("message", "Continue this task with new instructions", "Reopen", (instructions) => api("POST", `/tasks/${id}/reopen`, { instructions })),
    messages.some((m) => m.state === "queued") && [
      h("h2", null, "Messages not yet delivered"),
      h("div", { class: "panel" }, messages.filter((m) => m.state === "queued").map((m) => h("div", { class: "row" }, h("span", { class: "title" }, m.text), h("button", { onclick: async () => (await api("DELETE", `/messages/${m.id}`), render()) }, "Cancel")))),
    ],
    (references.length > 0 || attachments.length > 0) && [
      h("h2", null, "About"),
      h("div", { class: "panel" }, references.map((r) => h("a", { class: "row", href: r.url ?? "#", target: "_blank", rel: "noreferrer" }, h("span", { class: "title" }, `${r.kind} ${r.id} ${r.title ?? ""}`), standing(r) && h("span", { class: "badge" }, standing(r)))), attachments.map((a) => h("div", { class: "row" }, h("span", { class: "title" }, a.name), h("span", { class: "sub" }, `${Math.ceil(a.size / 1000)} KB`)))),
    ],
    locks.length > 0 && [
      h("h2", null, "Keeps for itself"),
      h("div", { class: "panel" }, locks.map((l) => h("div", { class: "row" }, h("span", { class: "title" }, l.path), h("span", { class: "sub" }, `since ${ago(l.since)}${l.waiting.length ? `; ${count(l.waiting.length, "task")} waiting: ${l.waiting.map((n) => `#${n}`).join(", ")}` : ""}`)))),
    ],
    h("h2", null, "Goal"),
    h("div", { class: "panel box text" }, task.goal),
    task.notes && [h("h2", null, "Notes"), h("div", { class: "panel box text" }, task.notes)],
    children.length > 0 && [h("h2", null, `Children · ${children.length}`), h("div", { class: "panel" }, children.map((c) => taskRow(c, null, runners))), moreChildren && h("div", { class: "meta" }, `Only ${children.length} of them are shown.`)],
    turns.length > 0 && [h("h2", null, `Turns · ${turns.length}`), h("div", { class: "panel" }, turns.map((t, i) => turnBlock(t, i === 0))), moreTurns && h("div", { class: "meta" }, `Only the latest ${turns.length} turns are shown.`)],
  );
}

const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What a question is based on. */
function evidenceBlock({ reasoning, checks, comparison, files }) {
  return h(
    "details",
    { class: "turn", "data-key": "evidence" },
    h("summary", null, h("span", { class: "grow" }, `Evidence: ${[checks.length && count(checks.length, "check"), comparison && "a comparison", files.length && count(files.length, "file")].filter(Boolean).join(", ") || "reasoning"}`)),
    reasoning && h("div", { class: "text" }, reasoning),
    checks.map((c) => h("div", { class: "row" }, h("span", { class: "title" }, c.name), h("span", { class: "sub" }, c.note ?? ""), h("span", { class: `badge ${{ ok: "done", failed: "failed", running: "running" }[c.state] ?? ""}` }, c.state))),
    comparison && h("table", null, h("caption", null, comparison.title), [comparison.columns, ...comparison.rows].map((row, i) => h("tr", null, row.map((cell) => h(i ? "td" : "th", null, cell))))),
    files.map((f) => h("details", { class: "turn", "data-key": f.path }, h("summary", null, h("span", { class: "grow" }, f.path), h("span", { class: "sub" }, `+${f.added} −${f.removed}`)), h("pre", { class: "log" }, f.diff ?? "(the diff is not included)"))),
  );
}

/** One line of a turn's output. */
function entryText(e) {
  if (e.type === "text") return e.text;
  if (e.type === "error") return `error: ${e.text}`;
  if (e.type === "tool") {
    // The call and its result come together or one after the other.
    const call = (e.input !== undefined || e.output === undefined) && `$ ${e.name} ${typeof e.input === "string" ? e.input : JSON.stringify(e.input ?? "")}`;
    return [call, e.output !== undefined && `  ${e.ok === false ? "failed: " : ""}${e.output}`].filter((l) => l !== false).join("\n");
  }
  if (e.type === "patch") return e.files.map((f) => `~ ${f.change} ${f.path}${f.diff ? `\n${f.diff}` : ""}`).join("\n");
  return `tokens: ${e.usage.inputTokens} in (${e.usage.cachedTokens} cached), ${e.usage.outputTokens} out`;
}

/** A text shown only on request. */
const fold = (title, text) => h("details", { class: "turn" }, h("summary", null, title), h("div", { class: "text" }, text));

/** What an agent printed about its failure; the sentence made of it stands elsewhere. */
const rawOf = (turn) => turn?.raw && fold("What the agent printed", turn.raw);

function turnBlock(turn, latest) {
  const running = turn.endedAt === null;
  const pre = h("pre", { class: "log" }, "…");
  const load = async () => {
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    const entries = [];
    for (let more = true; more; ) {
      const part = await api("GET", `/turns/${turn.id}/output?after=${entries.at(-1)?.seq ?? 0}`).catch((err) => {
        if (err.code !== "away") throw err;
        return { entries: [{ type: "text", text: `(${err.message}; the output lies there)` }], more: false };
      });
      entries.push(...part.entries);
      more = part.more;
    }
    pre.textContent = entries.map(entryText).join("\n") || "(no output)";
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  return h(
    "details",
    { class: "turn", "data-key": `turn ${turn.id}`, open: latest && running, ontoggle: (e) => e.target.open && load() },
    h(
      "summary",
      null,
      h("span", { class: "id" }, `turn ${turn.seq}`),
      h("span", { class: "grow" }, turn.reminder ? "reminder: choose a next action" : "", turn.diagnostic ?? ""),
      turn.ending && h("span", { class: "badge" }, `→ ${turn.ending.kind}`),
      h("span", { class: `badge ${running ? "running" : turn.exit === "ok" ? "done" : "failed"}` }, running ? "running" : turn.exit),
    ),
    rawOf(turn),
    pre,
  );
}

/** Where a task lives, what it writes and who does it; for tasks and automations alike. */
async function placeFields() {
  const { agents, spaces } = await getMeta();
  const space = h("select", null, spaces.map((s) => h("option", { value: s.id }, s.title)));
  const directory = h("input", { placeholder: "/path/to/the/project; empty if it changes nothing", value: localStorage.getItem("tjorch.directory") ?? "" });
  const agent = h("select", null, h("option", { value: "" }, "the one of the space"), agents.map((a) => h("option", { value: a }, a)));
  return {
    fields: [field("Space", space), field("Directory the agent changes", directory), field("Agent", agent)],
    read: () => {
      localStorage.setItem("tjorch.directory", directory.value);
      return { space: space.value, writes: directory.value ? [{ directory: directory.value }] : [], agent: agent.value || undefined };
    },
  };
}

async function newTaskView() {
  const place = await placeFields();
  const goal = h("textarea", { required: true, placeholder: "What should the agent achieve? Be specific about what done looks like." });
  const title = h("input", { placeholder: "Optional — defaults to the first line of the goal" });
  return h(
    "form",
    {
      class: "panel box",
      onsubmit: async () => {
        const { task } = await api("POST", "/tasks", { goal: goal.value, title: title.value || undefined, ...place.read() });
        location.hash = `#/task/${task.id}`;
      },
    },
    h("h1", null, "New task"),
    field("Goal", goal),
    place.fields,
    field("Title", title),
    h("div", { class: "actions" }, h("button", { class: "primary" }, "Create task"), h("a", { class: "button", href: "#/" }, "Cancel")),
  );
}

let answerPages = 1;
let answerSearch = "";
/** Every answer that was given, the latest first: to look up what was decided, when, and by whom. */
async function answersView() {
  const { items: decisions, next } = await pages(`/decisions?state=answered&person=*&limit=50${answerSearch && `&q=${encodeURIComponent(answerSearch)}`}`, answerPages);
  const given = ({ answer, options }) => (answer.reject ? ["Rejected", answer.text] : [options.find((o) => o.id === answer.option)?.label, answer.text]).filter(Boolean).join(" · ");
  const day = (d) => new Date(d.closedAt).toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  const search = h("input", { type: "search", placeholder: "Question or answer", "aria-label": "Search the answers", value: answerSearch });
  return h(
    "div",
    null,
    h("h1", null, "Answers"),
    h("form", { class: "inline", onsubmit: async () => {
      [answerSearch, answerPages] = [search.value.trim(), 1];
      await render();
    } }, search, h("button", null, "Search")),
    [...new Set(decisions.map(day))].map((date) => [
      h("h2", null, date),
      h("div", { class: "panel" }, decisions.filter((d) => day(d) === date).map((d) => h("a", { class: "row answered", "data-key": `answer ${d.id}`, href: `#/task/${d.taskId}` },
        h("div", { class: "grow" }, d.title, h("strong", null, given(d)), h("div", { class: "meta" }, `#${d.taskId} ${d.task.title}`)),
        h("div", { class: "meta" }, `${d.answer.by.id}, ${new Date(d.closedAt).toLocaleTimeString(undefined, { timeStyle: "short" })}`)))),
    ]),
    !decisions.length && h("div", { class: "panel empty" }, answerSearch ? "No answer fits that." : "No answers yet."),
    next && h("div", { class: "actions" }, h("button", { onclick: () => (answerPages++, render()) }, "Show more")),
  );
}

let automationPages = 1;
async function automationsView() {
  const [{ items: automations, next }, place] = await Promise.all([pages("/automations?limit=100", automationPages), placeFields()]);
  const act = (id, path) => async () => {
    await api("POST", `/automations/${id}/${path}`, {});
    render();
  };
  const goal = h("textarea", { required: true, placeholder: "What should the agent do each time?" });
  const schedule = h("input", { placeholder: "0 7 * * 1-5   (minute hour day month weekday)" });
  return h(
    "div",
    null,
    h("h1", null, "Automations"),
    h("div", { class: "meta" }, "What creates ordinary tasks by itself: at the times of a schedule, or for an event from a plugin or webhook. Each can also be started by hand."),
    automations.length
      ? h(
          "div",
          { class: "panel" },
          automations.map((a) =>
            h(
              "div",
              { class: "row acts", "data-key": `automation ${a.id}` },
              h("span", { class: "id" }, `#${a.id}`),
              h("span", { class: "title" }, a.title),
              h("span", { class: "sub" }, `${a.schedule ?? (a.trigger === "manual" ? "by hand" : a.event ?? "webhook")}${a.lastRun ? ` · ${a.lastRun.outcome} ${ago(a.lastRun.at)}` : ""}`),
              a.error && h("span", { class: "badge failed", title: a.error.text }, "broken"),
              h("span", { class: `badge ${a.enabled ? "done" : ""}` }, a.enabled ? "on" : "off"),
              h("button", { onclick: act(a.id, "run") }, "Run now"),
              h("button", { onclick: act(a.id, a.enabled ? "disable" : "enable") }, a.enabled ? "Disable" : "Enable"),
              h("button", { onclick: act(a.id, "duplicate") }, "Duplicate"),
              h("button", { class: "danger", onclick: () => confirm("Delete this automation? What it did can still be read.") && act(a.id, "remove")() }, "Delete"),
            ),
          ),
        )
      : h("div", { class: "panel empty" }, "No automations yet."),
    next && h("div", { class: "actions" }, h("button", { onclick: () => (automationPages++, render()) }, "Show more")),
    h("h2", null, "New automation"),
    h(
      "form",
      {
        class: "panel box",
        onsubmit: async () => {
          await api("POST", "/automations", { goal: goal.value, schedule: schedule.value || undefined, ...place.read() });
          goal.value = schedule.value = "";
          await render();
        },
      },
      field("Goal", goal),
      field("Schedule (cron, server local time); empty: started by hand", schedule),
      place.fields,
      h("div", { class: "actions" }, h("button", { class: "primary" }, "Create automation")),
    ),
  );
}

/** What tjorch itself tells every agent: the protocol, and the two texts people write. */
async function instructionsView(named) {
  const { spaces } = await getMeta();
  const space = named ?? spaces[0].id;
  const [{ parts, brief }, ...histories] = await Promise.all([api("GET", `/instructions?space=${space}`), ...["installation", "space"].map((part) => api("GET", `/instructions/${part}/versions?space=${space}`))]);
  const editor = (part, title, { items: versions }) => {
    const current = parts[part];
    // Named after its revision: what was typed into another one must not replace what somebody has saved meanwhile.
    const input = h("textarea", { rows: 10, "aria-label": title, "data-key": `${part} ${current.revision}`, value: current.text });
    const save = async (text) => {
      await api("POST", `/instructions/${part}`, { space, text, revision: current.revision });
      await render();
    };
    return [
      h("h2", null, title),
      h("div", { class: "panel box" }, input, h("div", { class: "meta" }, current.by ? `Revision ${current.revision}, by ${current.by.id}, ${ago(current.at)}. ${current.bytes} bytes.` : "Nothing written yet."), h("div", { class: "actions" }, h("button", { class: "primary", onclick: () => save(input.value) }, "Save"))),
      versions.slice(1).map((v) => h("details", { class: "turn" }, h("summary", null, h("span", { class: "grow" }, `Revision ${v.revision}, by ${v.by.id}, ${ago(v.at)}`)), h("div", { class: "text" }, v.text), h("div", { class: "actions" }, h("button", { onclick: () => save(v.text) }, "Go back to this")))),
    ];
  };
  return h(
    "div",
    null,
    h("h1", null, "Instructions"),
    h("div", { class: "meta" }, "What tjorch itself tells every agent that starts. The instructions of a dock come on top and are files in the dock."),
    spaces.length > 1 && h("select", { "aria-label": "Space", onchange: (e) => (location.hash = `#/instructions/${e.target.value}`) }, spaces.map((s) => h("option", { value: s.id, selected: s.id === space }, s.title))),
    editor("installation", "For everybody", histories[0]),
    editor("space", `For the space ${spaces.find((s) => s.id === space)?.title ?? space}`, histories[1]),
    h("h2", null, "The rest"),
    fold(`The protocol, part of tjorch: ${parts.protocol.bytes} bytes`, parts.protocol.text),
    fold(`A whole brief of a new task here: ${brief.bytes} bytes`, brief.text),
  );
}

/** A form around passwords. What `send` returns is shown instead of it; otherwise the page is drawn anew. */
function secretForm(heading, inputs, label, send, ...more) {
  const form = h("form", { class: "panel box", onsubmit: async () => {
    const over = await send().catch((err) => {
      throw err.unauthorized ? new Error("The name or the password is wrong.") : err;
    });
    if (over) form.replaceWith(over);
    else await render();
  } }, h("h1", null, heading), more, inputs, h("div", { class: "actions" }, h("button", { class: "primary" }, label)));
  return form;
}
const password = (placeholder, autocomplete) => h("input", { type: "password", placeholder, "aria-label": placeholder, autocomplete, required: true });
/** The two fields of a new password, and what was typed into both. */
function newPassword(person) {
  const [first, second] = [password("New password, at least 12 characters", "new-password"), password("The same again", "new-password")];
  const read = () => {
    if (first.value !== second.value) throw new Error("The two passwords are not the same.");
    return first.value;
  };
  return { fields: [h("input", { type: "hidden", autocomplete: "username", value: person }), first, second], read };
}

async function passwordView() {
  const { you } = await api("GET", "/status");
  const old = password("Old password", "current-password");
  const { fields, read } = newPassword(you.id);
  return secretForm("Change your password", [old, fields], "Change password", async () => {
    await api("POST", "/login/password", { old: old.value, new: read() });
    return h("div", { class: "panel box" }, h("p", null, "Your password is changed. Every other browser and command line is signed out."), h("a", { href: "#/" }, "Back to the tasks"));
  });
}

/** Where you are logged in. A command line is let in here, by the code it shows. */
async function loginsView() {
  const list = h("div", { class: "panel" });
  const row = ({ id, device, seenAt, endsAt, current }) => h("tr", null,
    h("td", null, device === null ? "Browser" : `Command line on ${device}`, current && " (this one)", h("div", { class: "sub" }, `used ${ago(seenAt)}${endsAt ? `, ends on ${new Date(endsAt).toLocaleDateString()} at the latest` : ""}`)),
    h("td", { class: "number" }, h("button", { "aria-label": `End ${device ?? "browser"}`, onclick: async () => {
      show(await api("POST", "/logins/end", { login: id }));
      if (current) await render();
    } }, "End")));
  const show = ({ logins }) => list.replaceChildren(logins.length ? h("table", { class: "stored" }, logins.map(row)) : h("div", { class: "empty" }, "Nowhere. You are here with the operator token."));
  show(await api("GET", "/logins"));
  const code = h("input", { placeholder: "ABCD-EFGH", "aria-label": "Code", autocomplete: "off", autocapitalize: "characters", required: true });
  const done = h("p", { role: "status" });
  return h("div", null,
    h("form", { class: "panel box", onsubmit: async () => {
      done.textContent = "";
      const confirmed = await api("POST", "/login/device/confirm", { code: code.value });
      code.value = "";
      done.textContent = `The command line on ${confirmed.device} is logged in as you.`;
      show(confirmed);
    } },
      h("h1", null, "Let a command line in"),
      h("p", null, h("code", null, "tjorch login"), " shows a code. Type only one that you see on your own machine right now: whoever shows it can do here what you can."),
      code, h("div", { class: "actions" }, h("button", { class: "primary" }, "Let it in")), done),
    h("h2", null, "Where you are logged in"),
    list,
  );
}

/** 340 kB, 25 MB, 1.2 GB: with one decimal below ten. */
function size(bytes) {
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  while (Math.abs(value) >= 999.5 && units.length > 1) (value /= 1000, units.shift());
  return `${units[0] === "kB" || Math.abs(value) >= 9.95 ? Math.round(value) : value.toFixed(1)} ${units[0]}`;
}

/** What is stored, for whom, and what would make room. Nothing is deleted from here. */
async function storageView() {
  const { database, attachments, copies, total, limit, disk, growth, runners, spaces, tasks, room } = await api("GET", "/storage");
  const table = (rows) => h("table", { class: "stored" }, rows.map(([name, bytes, note]) => h("tr", null, h("td", null, name, note && h("div", { class: "sub" }, note)), h("td", { class: "number" }, bytes === null ? "?" : size(bytes)))));
  const kinds = ["database", "attachments", "output", "worktrees"];
  const of = (name, stored) => [name, kinds.reduce((sum, kind) => sum + stored[kind], 0), kinds.filter((kind) => stored[kind]).map((kind) => `${kind} ${size(stored[kind])}`).join(", ")];
  return h("div", null,
    h("h1", null, "Storage"),
    h("div", { class: "meta" }, limit === null ? `${size(total)} are stored, without a limit (maxStorageGb in config.toml)` : `${size(total)} of ${size(limit)} are taken (maxStorageGb in config.toml)`),
    growth && h("div", { class: "meta" }, `${size(growth.bytes)} since ${growth.since}${growth.limitOn ? `; if it goes on like that, the limit is reached on ${growth.limitOn}` : ""}`),
    h("div", { class: "panel" }, table([
      ["Database", database.bytes, `${size(database.free)} of it are free for new rows and do not count`],
      ["Attachments", attachments],
      ["Copies of the database", copies],
      ["Free on the disk", disk.free, `of ${size(disk.bytes)}`],
    ])),
    room.length > 0 && [h("h2", null, "What would make room"), h("div", { class: "panel" }, table(room.map(({ setting, days, stored, output }) => [h("code", null, `${setting} = ${days}`), stored + output, output ? `${size(output)} of it output of agents, which does not count` : "in config.toml"])))],
    h("h2", null, "On the machines of the agents"),
    h("div", { class: "panel" }, table(runners.flatMap(({ name, output, worktrees }) => [[`Output (${name})`, output, output === null && "It was not connected when this was measured."], [`Worktrees (${name})`, worktrees, worktrees === null && output !== null && "They took too long to measure."]]))),
    spaces.length > 0 && [h("h2", null, "By space"), h("div", { class: "panel" }, table(spaces.map((stored) => of(stored.space, stored))))],
    tasks.length > 0 && [h("h2", null, "The largest tasks"), h("div", { class: "panel" }, table(tasks.map((stored) => of(stored.title === null ? `#${stored.id} in the space ${stored.space}, which you do not see` : h("a", { href: `#/task/${stored.id}` }, `#${stored.id} ${stored.title}`), stored))))],
  );
}

/** Whoever is not known sees how people log in here. The operator can always paste the token instead. */
async function loginView() {
  const { kind, title, problem, refused } = await api("GET", "/login");
  if (invitation) {
    const invited = await api("POST", "/login/invitation", { token: invitation });
    const { fields, read } = newPassword(invited.person);
    return secretForm(`Welcome, ${invited.name ?? invited.person}`, fields, "Set password", async () => {
      await api("POST", "/login/invitation", { token: invitation, password: read() });
      invitation = null;
    }, h("p", null, "Your name for logging in is ", h("strong", null, invited.person), ". Choose a password."));
  }
  const token = password("operator token", "off");
  const operator = h("details", null, h("summary", null, "I run this server"), secretForm("Connect", token, "Connect", async () => void localStorage.setItem(TOKEN_KEY, token.value.trim()),
    h("p", null, "Open the link printed by ", h("code", null, "tjorch open"), ", or paste the operator token from the file ", h("code", null, "operator-token"), " in the data directory.")));
  if (kind === "password") {
    const [person, secret] = [h("input", { placeholder: "Name", "aria-label": "Name", autocomplete: "username", required: true }), password("Password", "current-password")];
    return h("div", null, secretForm("Log in", [person, secret], "Log in", async () => void (await api("POST", "/login", { person: person.value, password: secret.value }))), operator);
  }
  const back = encodeURIComponent(`/${location.hash}`);
  const way = problem ? h("p", { class: "error" }, problem) : kind === "redirect" ? h("div", { class: "actions" }, h("a", { class: "button primary", href: `/api/v1/login/start?return=${back}` }, title ?? "Log in")) : h("p", null, "The login in front of this server did not say who you are.");
  return h("div", null, h("div", { class: "panel box" }, h("h1", null, "Log in"), refused && !problem && h("p", { class: "error" }, `You were not let in: ${refused}`), way), operator);
}

async function signOut(everywhere) {
  const { redirect } = await api("POST", "/logout", { everywhere });
  localStorage.removeItem(TOKEN_KEY);
  if (redirect) location.href = redirect;
  else await render();
}

// ---------------------------------------------------------------- router

/** The first `n` pages of a list. */
async function pages(path, n) {
  const items = [];
  let next = null;
  do {
    const page = await api("GET", next ? `${path}&cursor=${encodeURIComponent(next)}` : path);
    items.push(...page.items);
    next = page.next;
  } while (next && --n);
  return { items, next };
}

/** What people type into, open or have the focus on, each by a name that is the same when the page is drawn anew: its own, within the things (`data-key`) it is part of. */
function parts() {
  const found = new Map();
  for (const el of app.querySelectorAll("input, textarea, select, details, summary, button, a, pre.log")) {
    const own = el.dataset.key || el.matches("pre") ? "" : el.matches("details") ? el.firstChild.textContent : (el.getAttribute("aria-label") ?? el.labels?.[0]?.firstChild.textContent ?? el.textContent);
    let name = `${el.localName} ${own}`;
    for (let at = el; at !== app; at = at.parentElement) if (at.dataset.key) name = `${at.dataset.key} > ${name}`;
    let nth = name;
    for (let n = 2; found.has(nth); n++) nth = `${name} (${n})`;
    found.set(nth, el);
  }
  return found;
}

/** Shows a view. If it is the same page as before, nothing is lost that was typed, opened, scrolled to or chosen. */
function show(view, same) {
  const before = same ? [...parts()].map(([name, el]) => ({ name, el, scroll: el.scrollTop, focus: el === document.activeElement })) : [];
  const scroll = window.scrollY;
  app.replaceChildren(view);
  const after = parts();
  for (const { name, el, scroll, focus } of before) {
    const now = after.get(name);
    if (!now) continue;
    if (el.localName === "details") now.open = el.open;
    else if (el.localName === "pre") now.textContent = el.textContent;
    else if (el.localName === "select" ? [...now.options].some((o) => o.value === el.value) : el.matches("input, textarea")) now.value = el.value;
    now.scrollTop = scroll;
    if (!focus) continue;
    now.focus({ preventScroll: true });
    if (el.matches("input, textarea")) now.setSelectionRange(el.selectionStart, el.selectionEnd);
  }
  window.scrollTo(0, scroll);
}

/** Whether drawing the page anew by itself would get in the way: somebody types, has marked text to copy it, or has a password filled in, which a page may not read. */
const busy = () => (app.contains(document.activeElement) && document.activeElement.matches("input, textarea, select")) || !getSelection().isCollapsed || app.querySelector("input[type=password]") !== null;

let renderSeq = 0;
let shown = null;
async function render({ refresh = false } = {}) {
  if (refresh && busy()) return;
  const seq = ++renderSeq;
  const route = location.hash.replace(/^#/, "") || "/";
  for (const link of document.querySelectorAll("[data-nav]")) link.classList.toggle("active", link.dataset.nav === (/^\/(answers|automations|instructions)/.exec(route)?.[1] ?? "tasks"));
  let view;
  try {
    if (invitation) throw Object.assign(new Error(), { unauthorized: true });
    const task = /^\/task\/(\d+)$/.exec(route);
    if (task) view = await taskView(Number(task[1]));
    else if (route === "/new") view = refresh ? null : await newTaskView();
    else if (route.startsWith("/instructions")) view = refresh ? null : await instructionsView(route.split("/")[2]);
    else if (route === "/password") view = refresh ? null : await passwordView();
    else if (route === "/logins") view = refresh ? null : await loginsView();
    else if (route === "/answers") view = await answersView();
    else if (route === "/automations") view = await automationsView();
    else if (route === "/storage") view = refresh ? null : await storageView();
    else view = await tasksView();
  } catch (err) {
    view = err.unauthorized ? await loginView().catch((e) => h("div", { class: "panel box error" }, e.message)) : h("div", { class: "panel box error" }, err.message);
  }
  if (seq !== renderSeq || view === null || (refresh && busy())) return; // what began while it was loading counts as well
  show(view, shown === route);
  shown = route;
}

window.addEventListener("hashchange", () => {
  say("");
  automationPages = answerPages = 1;
  answerSearch = "";
  window.scrollTo(0, 0);
  render();
});
setInterval(() => document.visibilityState === "visible" && render({ refresh: true }), 3000);
render();
