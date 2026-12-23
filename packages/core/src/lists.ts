import type { SQLInputValue } from "node:sqlite";
import type { Engine } from "./engine.js";
import { rowToDecision, rowToMessage, rowToRule, rowToTask, rowToTurn, rowToWait, type Row } from "./rows.js";
import { CommandError, type DecisionSummary, type Message, type Page, type Rule, type SearchHit, type Task, type TaskState, type TaskSummary, type Turn, type Wait } from "./types.js";

export interface PageRequest {
  /** `next` of the page before. */
  cursor?: string;
  /** Default 50, at most 200. */
  limit?: number;
}

interface Query<T> {
  select: string;
  /** Conditions with their values; `false` leaves one out. */
  where: Array<false | [string, ...SQLInputValue[]]>;
  /** One or two columns, newest first. The last is unique, so a page begins exactly where the one before ended. */
  order: [string] | [string, string];
  row: (row: Row) => T;
}

/** One page of a list, and where the next one starts. Every list goes through here, so none can grow without limit. */
export function page<T>(engine: Engine, query: Query<T>, { cursor, limit = 50 }: PageRequest): Page<T> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new CommandError("invalid_input", "limit must be a whole number from 1 to 200");
  const conditions = query.where.filter((w) => w !== false);
  const [first, second] = query.order;
  if (cursor !== undefined) {
    const at = readCursor(cursor);
    if (at.length !== query.order.length) throw new CommandError("invalid_input", "this cursor belongs to another list");
    conditions.push(second ? [`(${first} < ? or (${first} = ? and ${second} < ?))`, at[0]!, at[0]!, at[1]!] : [`${first} < ?`, at[0]!]);
  }
  const where = conditions.length ? `where ${conditions.map(([sql]) => sql).join(" and ")}` : "";
  const rows = engine.all(`${query.select.replace("select ", `select ${query.order.map((column, i) => `${column} page${i}`).join(", ")}, `)} ${where} order by ${query.order.map((column) => `${column} desc`).join(", ")} limit ?`, ...conditions.flatMap(([, ...values]) => values), limit + 1);
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return { items: shown.map(query.row), next: rows.length > limit && last ? writeCursor(second ? [last.page0, last.page1] : [last.page0]) : null };
}

const writeCursor = (values: unknown[]): string => Buffer.from(JSON.stringify(values)).toString("base64url");
function readCursor(cursor: string): Array<string | number> {
  try {
    const values = JSON.parse(Buffer.from(cursor, "base64url").toString()) as unknown;
    if (Array.isArray(values) && values.every((v) => typeof v === "string" || typeof v === "number")) return values;
  } catch {
    // said below
  }
  throw new CommandError("invalid_input", "this is not a cursor of this list");
}

export interface TaskFilter {
  states?: TaskState[];
  person?: string;
  project?: string;
  parent?: number;
  automation?: number;
  /** Only tasks that wait for a person. */
  needsPerson?: boolean;
  reference?: { kind: string; id: string };
}

/** What clients list. Finished tasks are only returned when asked for; there are thousands. */
export class Lists {
  constructor(private readonly engine: Engine) {}

  tasks(filter: TaskFilter, request: PageRequest): Page<TaskSummary> {
    const states = filter.states ?? ["queued", "running", "waiting"];
    // Finished tasks come in the order they were finished, the others in the order they were created.
    const past = states.length > 0 && states.every((s) => s === "done" || s === "closed");
    return page(
      this.engine,
      {
        select: "select t.* from tasks t",
        where: [
          // The partial index on open tasks is used for the common case, whatever else is filtered by.
          !states.some((s) => s === "done" || s === "closed") && ["t.finished_at is null"],
          past && ["t.finished_at is not null"],
          [`t.state in (${states.map(() => "?").join(", ")})`, ...states],
          filter.person !== undefined && ["t.person = ?", filter.person],
          filter.project !== undefined && ["t.project = ?", filter.project],
          filter.parent !== undefined && ["t.parent_id = ?", filter.parent],
          filter.automation !== undefined && ["t.automation_id = ?", filter.automation],
          filter.needsPerson === true && [
            `exists (select 1 from waits w left join decisions d on d.id = w.decision_id where w.task_id = t.id and w.closed_at is null
               and (w.kind in ('person', 'takeover') or (w.kind = 'decision' and d.answer is null and d.snooze is null)))`,
          ],
          filter.reference !== undefined && ["exists (select 1 from task_refs x join refs r on r.id = x.ref where x.task_id = t.id and r.kind = ? and r.ref_id = ?)", filter.reference.kind, filter.reference.id],
        ],
        order: past ? ["t.finished_at", "t.id"] : ["t.id"],
        row: (row) => this.summary(rowToTask(row)),
      },
      request,
    );
  }

  /** A task as lists show it: without its long texts, with what it hangs on. */
  summary({ goal: _goal, notes: _notes, result, ...task }: Task): TaskSummary {
    const turn = task.state === "running" ? this.engine.activeTurn(task.id) : null;
    return {
      ...task,
      result: result && result.length > 300 ? `${result.slice(0, 300)}…` : result,
      wait: task.state === "waiting" ? this.engine.activeWait(task.id) : null,
      turn: turn && { id: turn.id, seq: turn.seq, startedAt: turn.startedAt, silentSince: turn.silentSince },
      references: this.engine.references.of(task.id),
    };
  }

  /** `open` includes answers that are still held; they can be taken back. */
  decisions(filter: { state?: "open" | "snoozed" | "answered" | "withdrawn"; person?: string; project?: string; text?: string }, request: PageRequest): Page<DecisionSummary> {
    const past = filter.state === "answered" || filter.state === "withdrawn";
    return page(
      this.engine,
      {
        select: "select d.*, t.title task_title, t.project task_project, t.state task_state from decisions d join tasks t on t.id = d.task_id",
        where: [
          { open: ["d.closed_at is null and d.snooze is null"], snoozed: ["d.closed_at is null and d.snooze is not null"], answered: ["d.closed_at is not null and d.answer is not null"], withdrawn: ["d.closed_at is not null and d.answer is null"] }[filter.state ?? "open"] as [string],
          filter.person !== undefined && ["d.person = ?", filter.person],
          filter.project !== undefined && ["t.project = ?", filter.project],
          // The kind is read off the row number, which the index has; and `+` keeps the walk along the newest answers instead of sorting all matches.
          filter.text !== undefined && [`+d.id in (select rowid / ${KINDS.length} from search where search match ? and rowid % ${KINDS.length} = ${KINDS.indexOf("decision")})`, matchQuery(filter.text)],
        ],
        order: past ? ["d.closed_at", "d.id"] : ["d.id"],
        row: (row) => {
          const { evidence, ...decision } = rowToDecision(row);
          return { ...decision, hasEvidence: evidence !== null, task: { id: decision.taskId, title: row.task_title as string, project: row.task_project as string | null, state: row.task_state as TaskState } };
        },
      },
      request,
    );
  }

  turns(taskId: number, request: PageRequest): Page<Turn> {
    return page(this.engine, { select: "select * from turns", where: [["task_id = ?", taskId]], order: ["seq"], row: rowToTurn }, request);
  }

  messages(taskId: number, request: PageRequest): Page<Message> {
    return page(this.engine, { select: "select * from messages", where: [["task_id = ?", taskId]], order: ["id"], row: rowToMessage }, request);
  }

  rules(filter: { person?: string; revoked?: boolean }, request: PageRequest): Page<Rule> {
    const now = this.engine.stamp();
    return page(
      this.engine,
      {
        select: "select r.*, (select count(*) from rule_uses u where u.rule_id = r.id) uses, (select max(at) from rule_uses u where u.rule_id = r.id) last_used_at from rules r",
        where: [filter.person !== undefined && ["r.person = ?", filter.person], !filter.revoked && ["r.state != 'revoked'"]],
        order: ["r.id"],
        row: (row) => rowToRule(row, now),
      },
      request,
    );
  }

  /** What was waited for and how it ended, for the history of a task. */
  waits(taskId: number, request: PageRequest): Page<Wait> {
    return page(this.engine, { select: "select * from waits", where: [["task_id = ?", taskId]], order: ["id"], row: rowToWait }, request);
  }

  /** Tasks, questions, automations and rules that contain all the words, beginnings of words included, the best match first. */
  search(text: string, kind: SearchHit["kind"] | undefined, { cursor, limit = 20 }: PageRequest): Page<SearchHit> {
    const from = cursor === undefined ? 0 : Number(readCursor(cursor)[0]);
    // Sorted by nothing but `rank`, SQLite makes excerpts only for the rows it returns and not for everything that matches.
    const rows = this.engine.all(
      `select kind, rowid, title, snippet(search, 2, '', '', '…', 24) excerpt from search
       where search match ? and rank match 'bm25(0, 4, 1)' ${kind ? `and rowid % ${KINDS.length} = ${KINDS.indexOf(kind)}` : ""} order by rank limit ? offset ?`,
      matchQuery(text), limit + 1, from,
    );
    const items = rows.slice(0, limit).map((r): SearchHit => {
      const id = Math.floor((r.rowid as number) / KINDS.length);
      const state = r.kind === "task" ? this.engine.getTask(id).state : r.kind === "decision" ? this.engine.getDecision(id).state : r.kind === "rule" ? this.engine.rules.get(id).state : null;
      return { kind: r.kind as SearchHit["kind"], id, title: r.title as string, excerpt: r.excerpt as string, state };
    });
    return { items, next: rows.length > limit ? writeCursor([from + limit]) : null };
  }
}

/** The search index numbers its rows by `id * 4 + position in this list`; see the triggers in the schema. */
const KINDS: SearchHit["kind"][] = ["task", "decision", "automation", "rule"];

/** Every word has to occur, at least as the beginning of one. Quoted, so that nothing typed is read as an operator. */
function matchQuery(text: string): string {
  const words = text.match(/[\p{L}\p{N}]+/gu);
  if (!words) throw new CommandError("invalid_input", "search for at least one word");
  return words.map((word) => `"${word}"*`).join(" ");
}
