// Goes through every order of events for the rules of runner.md, section 3: one task, one checkout, one server, one runner and
// a clone of its disk. Connections break, either side is killed, set back, copied or restored, a person stops a turn or
// declares it lost. It is the start of the simulator, and uses no code of TJorch.
//
//   node docs/design/runner-model.mjs          the rules hold; and without each single one of them something breaks
//   node docs/design/runner-model.mjs <name>   only that one; `more`, `more2` and `more3` go further and take longer
//
// The last three stop at 2.5 million states, and need minutes and `node --max-old-space-size=12000`.
//
// It exits with 1 if a rule does not hold, or if one turns out not to be needed.

/** The rules as runner.md has them. */
const RULES = {
  accept: "at once",     // a start is stored in the step in which it is received, and one from an old connection is ignored
  unknown: "same boot",  // "nothing has happened" only if the runner still is the process for which the turn was claimed
  writer: "of the record", // the server stores with a number the boot that wrote it, not the one that sends it
  history: "boot",       // a runner is let in only if the server's last record was written by a boot it knows, at that number
  resend: "open",        // after a connect the records of all runs that are open there or alive here are sent, whatever their number
  names: "kept",         // after 30 days only the content of a run goes, never its name
  digest: "closes",      // an end that cannot be stored closes the turn as failed
  order: "compare",      // nothing starts before everything has been compared and strays have ended
  calls: "all",          // the runner stores what the agent chose, whichever way it went
  stop: "age",           // a stop that was asked for after the agent had ended does not take its result
};
/** What each of them replaces: the obvious way, or that of the first draft. */
const WITHOUT = {
  accept: "late", unknown: "same pairing", writer: "the sender", history: "number", resend: "new", names: "deleted", digest: "counts", order: "any", calls: "kept ones", stop: "wins",
};
const clone = (x) => structuredClone(x);
const NONE = { breaks: 0, kills: 0, copy: 0, restore: 0, forget: 0, setback: 0, clone: 0, bad: 0, lost: 0, call: 0, stop: 0, turns: 2 };

const start = (left) => ({
  left, names: 0, boots: 1, uid: 0,
  server: { queued: true, turns: {}, have: { rev: 0, boot: null }, got: [] },
  wrote: [],               // machines whose records the server has stored since the clone was started
  copy: null, snap: null,
  altered: false,          // whether a disk was set back or cloned
  runners: [{ on: true, boot: "b1", disk: { rev: 0, hist: [["b1", 1]], runs: {} }, pending: [], live: [] }],
  conn: null,              // { who, synced, down: [], up: [] }
  spawned: {},             // run -> how often an agent was started for it
  chosen: [],              // runs whose agent has said how it ends
});
const put = (s, r, run, phase) => { r.disk.runs[run] = { ...(phase === "forgotten" ? {} : r.disk.runs[run]), phase, rev: ++r.disk.rev, uid: ++s.uid }; };
const bootOf = (disk, rev) => disk.hist.findLast(([, from]) => from <= rev)?.[0] ?? null;
const push = (s, r, run) => { if (s.conn && s.runners[s.conn.who] === r) s.conn.up.push({ record: run, ...r.disk.runs[run], boot: r.boot, by: bootOf(r.disk, r.disk.runs[run].rev) }); };
const open = (s) => Object.entries(s.server.turns).filter(([, t]) => t.fate === "open").map(([n]) => n);

function begin(s, r, run) {
  if (r.disk.runs[run]) return push(s, r, run);
  put(s, r, run, "begun"); push(s, r, run);
  r.live.push(run); s.spawned[run] = (s.spawned[run] ?? 0) + 1;
}
function restart(s, r) { // ends what carries the markers of its open runs, stores them as interrupted
  r.boot = `b${++s.boots}`; r.pending = [];
  r.disk.hist.push([r.boot, r.disk.rev + 1]);
  for (const [n, run] of Object.entries(r.disk.runs)) if (run.phase === "begun") { r.live = r.live.filter((l) => l !== n); put(s, r, n, "interrupted"); }
}
function close(s, run, fate) { s.server.turns[run].fate = fate; s.server.queued = fate !== "ended" && fate !== "person"; }

function* next(s0, rule) {
  const go = (what, f) => { const s = clone(s0); const bad = f(s); return [what, s, bad ?? check(s)]; };
  const { left, server, conn } = s0;
  const spend = (s, what) => { s.left[what]--; };
  if (!conn) for (const [i, r] of s0.runners.entries()) if (r.on) {
    const { have } = server;
    const refused = rule.history === "number" ? r.disk.rev < have.rev : have.rev > 0 && (r.disk.rev < have.rev || bootOf(r.disk, have.rev) !== have.boot);
    if (refused) {
      if (!s0.altered) yield go(`runner ${"AB"[i]} wants to connect`, () => `runner ${"AB"[i]} is refused for ever, although nobody has touched its disk`);
      continue;
    }
    yield go(`runner ${"AB"[i]} connects (rev ${r.disk.rev}, the server has ${have.rev})`, (s) => {
      const me = s.runners[i];
      const missed = Object.entries(me.disk.runs).find(([n, run]) => run.rev <= have.rev && !s.server.got.includes(run.uid) && s.server.turns[n]?.fate === "open" && rule.resend === "new");
      const other = s.wrote.find((w) => w !== i);
      s.conn = { who: i, synced: false, down: [], up: [], strays: [] };
      const is = open(s);
      for (const n of is) if (!me.disk.runs[n]) { put(s, me, n, "unknown"); }
      const send = Object.entries(me.disk.runs).filter(([n, run]) => run.rev > have.rev || (rule.resend === "open" && (is.includes(n) || me.live.includes(n)))).sort((a, b) => a[1].rev - b[1].rev);
      for (const [n] of send) push(s, me, n);
      s.conn.up.push({ current: true });
      if (other !== undefined) return `runner ${"AB"[i]} is let in although the server has stored what runner ${"AB"[other]} wrote since they were one`;
      if (missed) return `a record is never delivered: ${missed[0]} is "${missed[1].phase}" at runner ${"AB"[i]} under rev ${missed[1].rev}, the server says it has everything up to ${have.rev}`;
    });
  }
  if (conn) {
    const r0 = s0.runners[conn.who];
    if ((rule.order === "any" || (conn.synced && !conn.strays.length)) && server.queued && !open(s0).length && left.turns) yield go("the server claims a turn and sends start", (s) => {
      spend(s, "turns"); const n = `r${++s.names}`;
      s.server.turns[n] = { fate: "open", boot: r0.boot }; s.server.queued = false; s.conn.down.push(n);
    });
    if (conn.down.length) yield go(conn.down[0].stop ? `the order to stop ${conn.down[0].stop} arrives, and its agent ends` : `start ${conn.down[0]} arrives at the runner`, (s) => {
      const n = s.conn.down.shift(); const r = s.runners[s.conn.who];
      if (n.stop) { if (r.live.includes(n.stop)) { r.live = r.live.filter((l) => l !== n.stop); put(s, r, n.stop, "stopped"); push(s, r, n.stop); } return; }
      if (rule.accept === "at once") begin(s, r, n); else r.pending.push(n);
    });
    if (conn.up.length) {
      const m = conn.up[0];
      const take = (digests) => (s) => {
        s.conn.up.shift();
        if (m.current) return void (s.conn.synced = true);
        if (m.rev > s.server.have.rev) s.server.have = { rev: m.rev, boot: rule.writer === "of the record" ? m.by : m.boot };
        s.server.got.push(m.uid);
        if (s.runners.length > 1 && m.rev > s.snap.rev && !s.wrote.includes(s.conn.who)) s.wrote.push(s.conn.who);
        const t = s.server.turns[m.record];
        s.conn.strays = s.conn.strays.filter((n) => n !== m.record);
        if ((!t || t.fate !== "open") && m.phase === "begun") { s.conn.strays.push(m.record); s.conn.down.push({ stop: m.record }); }
        if (!t) { s.server.turns[m.record] = { fate: "stray" }; if (!open(s).length) s.server.queued = false; return; }
        if (!t || t.fate !== "open") return;
        if (!digests) { spend(s, "bad"); if (rule.digest === "closes") close(s, m.record, "person"); return; }
        t.chosen ||= !!m.chosen;
        if (m.phase === "begun" && t.stop && !s.conn.down.some((d) => d.stop === m.record)) s.conn.down.push({ stop: m.record });
        if (m.phase === "ended") {
          const late = t.stop === "after its end";
          if (t.stop && !(late && rule.stop === "age")) { close(s, m.record, "person"); return late ? `the result of ${m.record} is thrown away for a stop that came after it` : null; }
          close(s, m.record, "ended");
          if (s.chosen.includes(m.record) && !t.chosen) return `what the agent of ${m.record} chose is lost`;
        }
        if (m.phase === "forgotten" || m.phase === "stopped") close(s, m.record, "person");
        if (m.phase === "interrupted") close(s, m.record, "interrupted");
        if (m.phase === "unknown") {
          const never = rule.unknown === "same pairing" || t.boot === s.runners[s.conn.who].boot;
          close(s, m.record, never ? "unstarted" : "person");
          if (never && s.spawned[m.record]) return `"nothing has happened" is said of ${m.record}, whose agent was started`;
        }
      };
      yield go(m.current ? "current arrives" : `record ${m.rev} arrives: ${m.record} ${m.phase}`, take(true));
      if (!m.current && left.bad && m.phase !== "begun") yield go(`record ${m.rev} arrives (${m.record} ${m.phase}) and cannot be stored`, take(false));
    }
    if (left.breaks) yield go("the connection breaks", (s) => { spend(s, "breaks"); s.conn = null; });
  }
  for (const [i, r] of s0.runners.entries()) {
    const who = "AB"[i];
    if (!r.on) continue;
    for (const n of r.pending) yield go(`runner ${who} stores ${n} and starts its agent`, (s) => { const me = s.runners[i]; me.pending = me.pending.filter((p) => p !== n); if (me.disk.runs[n]?.phase === "unknown") delete me.disk.runs[n]; begin(s, me, n); });
    for (const n of r.live) yield go(`the agent of ${n} ends by itself at ${who}`, (s) => { const me = s.runners[i]; me.live = me.live.filter((l) => l !== n); put(s, me, n, "ended"); push(s, me, n); });
    if (left.call) for (const n of r.live) if (!s0.chosen.includes(n)) {
      const online = conn?.who === i && conn.synced && server.turns[n]?.fate === "open";
      yield go(`the agent of ${n} chooses how it ends, ${online ? "and the server takes it" : `kept by runner ${who}`}`, (s) => {
        spend(s, "call"); s.chosen.push(n); const me = s.runners[i];
        if (online) s.server.turns[n].chosen = true;
        if (online && rule.calls === "kept ones") return;
        me.disk.runs[n].chosen = true; put(s, me, n, "begun"); push(s, me, n);
      });
    }
    if (left.kills) yield go(`runner ${who} is killed and starts again`, (s) => { spend(s, "kills"); if (s.conn?.who === i) s.conn = null; restart(s, s.runners[i]); });
    if (left.forget) for (const [n, run] of Object.entries(r.disk.runs)) if (run.phase === "ended" && server.got.includes(run.uid)) yield go(`30 days pass; runner ${who} forgets ${n}`, (s) => { spend(s, "forget"); if (rule.names === "deleted") delete s.runners[i].disk.runs[n]; else put(s, s.runners[i], n, "forgotten"); });
  }
  const parked = !server.queued && !open(s0).length && !Object.values(server.turns).some((t) => t.fate === "ended");
  if (parked) yield go("a person sends the task back to work", (s) => { s.server.queued = true; });
  if (left.lost && !conn) for (const n of open(s0)) yield go(`a person declares ${n} lost`, (s) => { spend(s, "lost"); close(s, n, "person"); });
  if (left.stop) for (const n of open(s0)) if (!server.turns[n].stop) yield go(`a person stops ${n}`, (s) => {
    spend(s, "stop");
    s.server.turns[n].stop = s.runners.some((r) => r.disk.runs[n]?.phase === "ended") ? "after its end" : "before";
    if (s.conn) s.conn.down.push({ stop: n });
  });
  if (left.copy) yield go("the server is copied", (s) => { spend(s, "copy"); s.copy = clone(s.server); });
  if (left.restore && s0.copy) yield go("the server is restored from the copy", (s) => { spend(s, "restore"); s.server = clone(s.copy); s.conn = null; });
  if ((left.setback || left.clone) && !s0.snap) yield go("a snapshot of the runner's disk is made", (s) => { s.snap = clone(s.runners[0].disk); });
  if (left.setback && s0.snap) yield go("the runner's machine is set back to the snapshot", (s) => { spend(s, "setback"); s.altered = true; if (s.conn?.who === 0) s.conn = null; const r = s.runners[0]; r.disk = clone(s.snap); r.live = []; restart(s, r); });
  if (left.clone && s0.snap) yield go("the snapshot is started as a second machine B", (s) => { spend(s, "clone"); s.altered = true; const r = { on: true, boot: "", disk: clone(s.snap), pending: [], live: [] }; s.runners.push(r); restart(s, r); });
}

function check(s) {
  for (const [n, times] of Object.entries(s.spawned)) if (times > 1) return `the agent of ${n} was started ${times} times`;
  for (const [i, r] of s.runners.entries()) if (r.live.length > 1) return `two agents in one checkout at ${"AB"[i]}: ${r.live.join(", ")}`;
  if (s.conn?.synced && !s.conn.up.length && !s.conn.down.length) {
    const r = s.runners[s.conn.who];
    if (!r.pending.length) for (const n of open(s)) if (r.disk.runs[n]?.phase !== "begun") return `${n} stays open for ever: the runner has it as "${r.disk.runs[n]?.phase}", nothing is on its way`;
  }
  return null;
}

/** Looks through all orders, the short ones first. Returns the first that breaks something, or null. */
function search(rule, left, most = 5_000_000) {
  const first = start({ ...NONE, ...left });
  const seen = new Map([[JSON.stringify(first), null]]);
  let layer = [first];
  for (let depth = 1; layer.length; depth++) {
    const after = [];
    for (const s of layer) {
      const key = JSON.stringify(s);
      for (const [what, t, bad] of next(s, rule)) {
        if (bad) {
          const steps = [what];
          for (let at = key; seen.get(at); at = seen.get(at)[0]) steps.unshift(seen.get(at)[1]);
          return { bad, steps };
        }
        const k = JSON.stringify(t);
        if (seen.has(k)) continue;
        seen.set(k, [key, what]);
        after.push(t);
      }
      if (seen.size > most) return { states: seen.size, depth };
    }
    layer = after;
  }
  return { states: seen.size };
}

const HOLD = {
  lost: ["breaks, a kill, a turn declared lost", { breaks: 2, kills: 1, lost: 1 }],
  restore: ["breaks, a kill, a restored copy, 30 days", { breaks: 2, kills: 1, copy: 1, restore: 1, forget: 1 }],
  setback: ["breaks, a kill, a disk set back, a record that cannot be stored", { breaks: 2, kills: 1, setback: 1, bad: 1 }],
  clone: ["breaks, a kill, a cloned disk", { breaks: 2, kills: 1, clone: 1 }],
  choose: ["breaks, a kill, a restored copy, agents that choose how they end", { breaks: 1, kills: 1, copy: 1, restore: 1, call: 2 }],
  stop: ["breaks, a kill, a person who stops, an agent that chooses", { breaks: 2, kills: 1, stop: 1, call: 1 }],
};
const MORE = {
  more: ["three turns, 3 breaks, 2 kills, a restored copy, 30 days, a bad record, declared lost", { turns: 3, breaks: 3, kills: 2, copy: 1, restore: 1, forget: 1, bad: 1, lost: 1 }],
  more2: ["three turns, a disk set back, a clone, declared lost", { turns: 3, breaks: 2, kills: 1, setback: 1, clone: 1, lost: 1 }],
  more3: ["a restored copy together with a disk set back, a stop and a choice", { breaks: 2, kills: 1, copy: 1, restore: 1, setback: 1, stop: 1, call: 1 }],
};
const NEEDED = {
  accept: { breaks: 1 }, writer: { breaks: 1, kills: 1 }, unknown: { breaks: 1, setback: 1 }, history: { breaks: 3, clone: 1 }, resend: { breaks: 2, kills: 1, lost: 1 }, names: { copy: 1, restore: 1, forget: 1 },
  digest: { bad: 1 }, order: { breaks: 2, lost: 1 }, calls: { copy: 1, restore: 1, call: 1 }, stop: { breaks: 1, stop: 1 },
};

const only = process.argv[2];
let wrong = 0;
const told = ({ bad, steps }) => `${steps.map((x, i) => `    ${i + 1}. ${x}`).join("\n")}\n    => ${bad}`;
for (const [name, [title, left]] of Object.entries({ ...HOLD, ...(only in MORE ? MORE : {}) })) {
  if (only && only !== name) continue;
  const began = performance.now();
  const found = search(RULES, left, only in MORE ? 2_500_000 : undefined);
  if (found.bad) wrong++;
  console.log(found.bad ? `BROKEN  ${name}: ${title}\n${told(found)}` : `${found.depth ? `no fault up to ${found.depth} steps` : "HOLDS "}  ${name}: ${title}: ${found.depth ? "" : "all "}${found.states} states, ${((performance.now() - began) / 1000).toFixed(1)} s`);
}
for (const [name, left] of Object.entries(NEEDED)) {
  if (only && only !== `without-${name}`) continue;
  const found = search({ ...RULES, [name]: WITHOUT[name] }, left);
  if (!found.bad) wrong++;
  console.log(found.bad ? `NEEDED  ${name}: "${RULES[name]}" instead of "${WITHOUT[name]}": ${found.steps.length} steps to: ${found.bad}${only ? `\n${told(found)}` : ""}` : `NOT NEEDED  ${name}: nothing breaks with "${WITHOUT[name]}"`);
}
process.exitCode = wrong ? 1 : 0;
