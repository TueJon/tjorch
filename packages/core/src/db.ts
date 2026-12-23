import { DatabaseSync } from "node:sqlite";

/**
 * `pragma user_version` before the first schema below. Databases with a smaller number were written
 * by tjorch 0.1, or while this version was being built, and have another shape; they are refused,
 * not converted.
 */
const BASE_VERSION = 30;

/** Schema versions, applied in order. Never edit a published entry; append a new one. */
const MIGRATIONS: string[] = [
  `
  create table tasks (
    id integer primary key autoincrement,
    title text not null,
    goal text not null,
    provider text not null default 'directory',
    workspace text not null,
    workspace_options text not null default '{}',
    lease text,
    agent text not null,
    agent_options text not null default '{}',
    parent_id integer references tasks(id),
    automation_id integer references automations(id) on delete set null,
    state text not null check (state in ('queued','running','waiting','done')),
    urgent integer not null default 0,
    notes text,
    result text,
    budget_turns integer,
    budget_tokens integer,
    budget_turns_base integer not null default 0,
    budget_tokens_base integer not null default 0,
    takeover text,
    created_by text not null,
    created_at text not null,
    updated_at text not null,
    queued_at text,
    blocked text,
    revision integer not null default 1
  );
  create index tasks_state on tasks(state, urgent, queued_at);
  create index tasks_parent on tasks(parent_id);
  create index tasks_automation on tasks(automation_id);

  create table sessions (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    adapter text not null,
    native_id text,
    cwd text not null,
    owner text not null default 'agent',
    context_tokens integer,
    resume_next integer not null default 0,
    terminal_marker text,
    created_at text not null,
    last_used_at text not null
  );
  create index sessions_task on sessions(task_id, id);

  create table turns (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    seq integer not null,
    agent text not null,
    session_id integer references sessions(id),
    mode text not null default 'fresh' check (mode in ('fresh','resume')),
    token_hash text not null,
    started_at text not null,
    ended_at text,
    exit text check (exit in ('ok','failed','stopped','interrupted')),
    failure text,
    ending text,
    diagnostic text,
    reminder integer not null default 0,
    notes_saved integer not null default 0,
    stop_requested integer not null default 0,
    auto_resumed integer not null default 0,
    brief_wait integer not null default 0,
    input_tokens integer,
    cached_tokens integer,
    output_tokens integer,
    context_tokens integer,
    marker text not null,
    silent_since text,
    unique (task_id, seq)
  );
  create unique index turns_one_active on turns(task_id) where ended_at is null;

  create table waits (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    kind text not null check (kind in ('decision','time','task','children','check','person','takeover')),
    reason text not null,
    wake_at text,
    for_task integer references tasks(id),
    check_name text,
    check_args text,
    evidence text,
    decision text,
    answer text,
    budget_of integer references tasks(id),
    replaces integer references waits(id),
    created_at text not null,
    closed_at text,
    closed_cause text,
    note text
  );
  create unique index waits_one_active on waits(task_id) where closed_at is null;
  create index waits_task on waits(task_id, id);

  create table messages (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    actor text not null,
    text text not null,
    state text not null default 'queued' check (state in ('queued','delivered','cancelled')),
    turn_id integer references turns(id),
    created_at text not null,
    delivered_at text
  );
  create index messages_task on messages(task_id, id);
  create index messages_turn on messages(turn_id);

  create table events (
    id integer primary key autoincrement,
    task_id integer references tasks(id),
    turn_id integer references turns(id),
    actor text not null,
    kind text not null,
    payload text not null default '{}',
    at text not null
  );
  create index events_task on events(task_id, id);
  create index events_turn on events(turn_id);

  create table receipts (
    actor text not null,
    request_id text not null,
    fingerprint text not null,
    result text not null,
    at text not null,
    primary key (actor, request_id)
  );

  create table automations (
    id integer primary key autoincrement,
    title text not null,
    schedule text not null,
    timezone text,
    goal text not null,
    agent text not null,
    provider text not null default 'directory',
    workspace text not null,
    probe text,
    purpose text,
    scope text,
    questions_per_month integer,
    enabled integer not null default 1,
    error text,
    last_slot text,
    revision integer not null default 1,
    created_at text not null
  );

  create table automation_runs (
    id integer primary key autoincrement,
    automation_id integer not null references automations(id) on delete cascade,
    slot text not null,
    at text not null,
    outcome text not null,
    exit_code integer,
    output text,
    task_id integer references tasks(id),
    unique (automation_id, slot)
  );

  create table plugin_cursors (
    plugin text primary key,
    last_event_id integer not null
  );
  `,
];

/** Opens (and migrates) a tjorch database. Use ":memory:" in tests. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  // Foreign keys are a per-connection setting in SQLite; without this line they are not enforced.
  db.exec("pragma journal_mode = WAL; pragma foreign_keys = ON; pragma busy_timeout = 5000;");
  const { user_version: found } = db.prepare("pragma user_version").get() as { user_version: number };
  if (found !== 0 && found < BASE_VERSION) {
    db.close();
    throw new Error(`${path} was written by an earlier version of tjorch. This version does not convert it; start with a new data directory.`);
  }
  for (let v = Math.max(found, BASE_VERSION); v < BASE_VERSION + MIGRATIONS.length; v++) {
    db.exec("begin immediate");
    try {
      db.exec(MIGRATIONS[v - BASE_VERSION]!);
      db.exec(`pragma user_version = ${v + 1}`);
      db.exec("commit");
    } catch (err) {
      db.exec("rollback");
      throw err;
    }
  }
  return db;
}
