import { DatabaseSync } from "node:sqlite";

/** A database of tjorch: that of a server, or that of a runner by itself. */
export interface DatabaseKind {
  /** Its `pragma application_id`. */
  applicationId: number;
  /** Schema versions, applied in order. Never edit a published entry; append a new one. */
  migrations: string[];
  /** Called before the migrations of one that has the schema `found`. What it returns is called after them. */
  prepare?(db: DatabaseSync, found: number): () => void;
}

/** Schema versions of the server, applied in order. Never edit a published entry; append a new one. */
export const MIGRATIONS: string[] = [
  `
  create table tasks (
    id integer primary key autoincrement,
    title text not null,
    goal text not null,
    context text not null,
    writes text not null,
    agent text not null,
    model text,
    project text,
    person text not null,
    parent_id integer references tasks(id),
    automation_id integer references automations(id) on delete set null,
    run_id integer references automation_runs(id) on delete set null,
    state text not null,
    urgent integer not null default 0,
    notes text,
    result text,
    budget_turns integer,
    budget_tokens integer,
    budget_turns_base integer not null default 0,
    budget_tokens_base integer not null default 0,
    closed text,
    pending text,
    fresh_next integer not null default 0,
    created_by text not null,
    created_at text not null,
    updated_at text not null,
    queued_at text,
    finished_at text,
    blocked text,
    revision integer not null default 1
  );
  create index tasks_state on tasks(state, id);
  create index tasks_open on tasks(id) where finished_at is null;
  create index tasks_finished on tasks(finished_at, id) where finished_at is not null;
  create index tasks_parent on tasks(parent_id);
  create index tasks_automation on tasks(automation_id, id);
  create index tasks_run on tasks(run_id) where run_id is not null;

  -- Checkouts tasks work in without a worktree of their own, from the first turn to the end of the task.
  create table locks (
    id integer primary key autoincrement,
    path text not null,
    task_id integer not null references tasks(id),
    admitted integer not null, -- a turn of the task runs or is being prepared there
    used integer not null default 0, -- a turn has run there, so there may be work that is not committed
    unique (path, task_id)
  );
  create unique index locks_admitted on locks(path) where admitted = 1;

  create table sessions (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    adapter text not null,
    account text not null,
    model text,
    native_id text,
    cwd text,
    held_by text,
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
    model text,
    account text not null,
    session_id integer references sessions(id),
    mode text not null default 'fresh',
    token_hash text not null,
    started_at text not null,
    ended_at text,
    exit text,
    failure text,
    ending text,
    diagnostic text,
    reminder integer not null default 0,
    notes_saved integer not null default 0,
    superseded integer not null default 0,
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

  create table decisions (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    person text not null,
    question text not null,
    done text,
    effect text,
    risk text,
    options text not null,
    action text,
    rule_note text,
    rule text,
    group_key text,
    evidence text,
    premise text,
    until text not null,
    revision integer not null default 1,
    changed text,
    snooze text,
    answer text,
    effective_at text,
    asked_at text not null,
    closed_at text
  );
  create index decisions_open on decisions(id) where closed_at is null;
  create index decisions_task on decisions(task_id, id);
  create index decisions_closed on decisions(closed_at, id) where closed_at is not null;

  create table rules (
    id integer primary key autoincrement,
    title text not null,
    person text not null,
    state text not null default 'active',
    automation_id integer, -- a rule outlives its automation, revoked: its uses say who allowed what
    project text,
    task_id integer references tasks(id),
    class text not null,
    targets text not null,
    conditions text not null,
    premise text,
    expires_at text,
    max_uses integer,
    from_decision integer references decisions(id),
    revision integer not null default 1,
    created_at text not null
  );
  create index rules_class on rules(class);

  create table rule_uses (
    id integer primary key autoincrement,
    rule_id integer not null references rules(id) on delete cascade,
    decision_id integer not null unique references decisions(id),
    task_id integer not null references tasks(id),
    at text not null
  );
  create index rule_uses_rule on rule_uses(rule_id, id);

  create table waits (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    kind text not null,
    reason text not null,
    until text not null,
    for_task integer references tasks(id),
    check_name text,
    check_args text,
    evidence text,
    decision_id integer references decisions(id),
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
    state text not null default 'queued',
    turn_id integer references turns(id),
    created_at text not null,
    effective_at text not null,
    delivered_at text
  );
  create index messages_task on messages(task_id, id);
  create index messages_turn on messages(turn_id);
  create index messages_queued on messages(task_id) where state = 'queued';

  create table attachments (
    id integer primary key autoincrement,
    task_id integer not null references tasks(id),
    message_id integer references messages(id),
    name text not null,
    media_type text not null,
    size integer not null,
    actor text not null,
    created_at text not null
  );
  create index attachments_task on attachments(task_id, id);

  create table refs (
    id integer primary key autoincrement,
    kind text not null,
    ref_id text not null,
    url text,
    title text,
    state text,
    updated_at text not null,
    unique (kind, ref_id)
  );
  create table task_refs (
    task_id integer not null references tasks(id),
    ref integer not null references refs(id),
    primary key (task_id, ref)
  ) without rowid;
  create index task_refs_ref on task_refs(ref, task_id);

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
    context text not null,
    writes text not null,
    probe text,
    purpose text,
    scope text,
    questions_per_month integer,
    remind_after_hours real not null,
    catch_up_minutes real not null,
    project text,
    person text not null,
    enabled integer not null default 1,
    error text,
    revision integer not null default 1,
    created_at text not null
  );

  create table automation_runs (
    id integer primary key autoincrement,
    automation_id integer not null references automations(id) on delete cascade,
    slot text not null,
    at text not null,
    outcome text not null,
    attempts integer not null default 0,
    missed integer not null default 0,
    reported integer,
    output text,
    unique (automation_id, slot)
  );
  create index automation_runs_open on automation_runs(id) where outcome in ('due', 'running');

  -- What probes report, by key.
  create table findings (
    id integer primary key autoincrement,
    automation_id integer not null references automations(id) on delete cascade,
    key text not null,
    title text not null,
    body text not null,
    settle_minutes real not null,
    since text not null,
    reported_at text not null,
    missing_since text,
    gone_at text,
    task_id integer references tasks(id),
    unique (automation_id, key)
  );

  -- What providers said about the quota of an account, for each of its windows.
  create table quotas (
    account text not null,
    window text not null,
    used real not null,
    reset_at text,
    seen_at text not null,
    primary key (account, window)
  ) without rowid;

  create table meta (
    key text primary key,
    value
  );

  create table plugin_cursors (
    plugin text primary key,
    last_event_id integer not null
  );

  -- Full-text search. Row numbers are id * 4 + 0 for tasks, 1 for decisions, 2 for automations, 3 for rules.
  create virtual table search using fts5(kind unindexed, title, body, tokenize = "unicode61 remove_diacritics 2", prefix = "2 3");
  create trigger search_task_new after insert on tasks begin
    insert into search (rowid, kind, title, body) values (new.id * 4, 'task', new.title, new.goal);
  end;
  create trigger search_task after update of title, goal, notes, result on tasks begin
    delete from search where rowid = new.id * 4;
    insert into search (rowid, kind, title, body) values (new.id * 4, 'task', new.title, coalesce(new.result || char(10), '') || new.goal || coalesce(char(10) || new.notes, ''));
  end;
  create trigger search_decision_new after insert on decisions begin
    insert into search (rowid, kind, title, body) values (new.id * 4 + 1, 'decision', new.question, coalesce(new.done, '') || ' ' || coalesce(new.effect, ''));
  end;
  create trigger search_decision after update of question, done, effect on decisions begin
    delete from search where rowid = new.id * 4 + 1;
    insert into search (rowid, kind, title, body) values (new.id * 4 + 1, 'decision', new.question, coalesce(new.done, '') || ' ' || coalesce(new.effect, ''));
  end;
  create trigger search_automation_new after insert on automations begin
    insert into search (rowid, kind, title, body) values (new.id * 4 + 2, 'automation', new.title, new.goal || ' ' || coalesce(new.purpose, ''));
  end;
  create trigger search_automation after update of title, goal, purpose on automations begin
    delete from search where rowid = new.id * 4 + 2;
    insert into search (rowid, kind, title, body) values (new.id * 4 + 2, 'automation', new.title, new.goal || ' ' || coalesce(new.purpose, ''));
  end;
  create trigger search_automation_gone after delete on automations begin
    delete from search where rowid = old.id * 4 + 2;
  end;
  create trigger search_rule_new after insert on rules begin
    insert into search (rowid, kind, title, body) values (new.id * 4 + 3, 'rule', new.title, new.class || ' ' || new.targets);
  end;
  create trigger search_rule after update of title, class, targets on rules begin
    delete from search where rowid = new.id * 4 + 3;
    insert into search (rowid, kind, title, body) values (new.id * 4 + 3, 'rule', new.title, new.class || ' ' || new.targets);
  end;
  create trigger search_rule_gone after delete on rules begin
    delete from search where rowid = old.id * 4 + 3;
  end;
  `,
  // Spaces and docks. Rows from before get the first space when a server starts (see Spaces.begin).
  `
  create table spaces (
    id text primary key,
    title text not null,
    owner text unique, -- whose own space it is
    dock text not null,
    docks text not null,
    agent text,
    model text,
    language text,
    revision integer not null default 1,
    created_at text not null
  );
  create table space_members (
    space_id text not null references spaces(id),
    person text not null,
    primary key (space_id, person)
  ) without rowid;
  create index space_members_person on space_members(person, space_id);

  -- What agents are told; the row with the highest revision holds, the others are its history.
  create table instructions (
    space_id text references spaces(id), -- null: the whole installation
    revision integer not null,
    text text not null,
    actor text not null,
    at text not null
  );
  create unique index instructions_revision on instructions(coalesce(space_id, ''), revision);

  alter table tasks add column space_id text references spaces(id);
  alter table tasks add column dock text not null default '';
  alter table tasks add column docks text not null default '[]';
  update tasks set dock = json_extract(context, '$.ref'), docks = coalesce(json_extract(context, '$.options.with'), '[]') where json_extract(context, '$.provider') = 'agentdock';
  alter table tasks drop column context;
  create index tasks_space on tasks(space_id, id);
  alter table automations add column space_id text references spaces(id);
  alter table automations add column docks text not null default '[]';
  update automations set docks = coalesce(json_extract(context, '$.options.with'), '[]') where json_extract(context, '$.provider') = 'agentdock';
  alter table automations drop column context;

  -- What starts an automation. Only one of the kind 'schedule' has a schedule; SQLite cannot make a column nullable, so it is made anew.
  alter table automations rename column schedule to old_schedule;
  alter table automations add column schedule text;
  alter table automations add column trigger text not null default 'schedule'; -- manual | schedule | event
  alter table automations add column event text; -- the plugin's event it listens to, or null for a webhook of its own
  alter table automations add column secret text; -- of the webhook
  alter table automations add column removed_at text; -- its runs and tasks stay
  update automations set schedule = old_schedule;
  alter table automations drop column old_schedule;
  alter table automations drop column questions_per_month;
  alter table automation_runs add column event text; -- {key, payload}
  create index automations_event on automations(event) where event is not null;

  -- Full-text search is built anew at the end, with other texts and row numbers.
  drop table search;
  drop trigger search_task_new;
  drop trigger search_task;
  drop trigger search_decision_new;
  drop trigger search_decision;
  drop trigger search_automation_new;
  drop trigger search_automation;
  drop trigger search_automation_gone;

  -- Only people answer; what an agent may do alone is a text. An answer of a rule that has not taken effect goes to the person.
  drop table rule_uses;
  drop table rules;
  update decisions set answer = null, effective_at = null, revision = revision + 1 where closed_at is null and json_extract(answer, '$.by.kind') = 'rule';
  alter table decisions drop column action;
  alter table decisions drop column rule_note;
  alter table decisions drop column rule;
  alter table decisions drop column group_key;

  -- A question is a title, its background, what each option brings about, and details.
  alter table decisions rename column question to title;
  alter table decisions add column background text not null default '';
  alter table decisions add column details text;
  update decisions set details = nullif(trim(coalesce('Done so far: ' || done || char(10), '') || coalesce('It starts: ' || effect || char(10), '') || coalesce('Risk (' || json_extract(risk, '$.level') || '): ' || json_extract(risk, '$.text'), ''), char(10)), ''),
    options = (select json_group_array(json_set(value, '$.effect', '')) from json_each(options));
  alter table decisions drop column done;
  alter table decisions drop column effect;
  alter table decisions drop column risk;
  -- A turn that was cut off while it asked in the old form is asked again how it ends.
  update turns set ending = null where ended_at is null and json_extract(ending, '$.kind') = 'ask';

  -- Row numbers are id * 3 + 0 for tasks, 1 for decisions, 2 for automations.
  create virtual table search using fts5(kind unindexed, title, body, tokenize = "unicode61 remove_diacritics 2", prefix = "2 3");
  create trigger search_task_new after insert on tasks begin
    insert into search (rowid, kind, title, body) values (new.id * 3, 'task', new.title, new.goal);
  end;
  create trigger search_task after update of title, goal, notes, result on tasks begin
    delete from search where rowid = new.id * 3;
    insert into search (rowid, kind, title, body) values (new.id * 3, 'task', new.title, coalesce(new.result || char(10), '') || new.goal || coalesce(char(10) || new.notes, ''));
  end;
  create trigger search_decision_new after insert on decisions begin
    insert into search (rowid, kind, title, body) values (new.id * 3 + 1, 'decision', new.title, new.background || ' ' || coalesce(new.details, ''));
  end;
  create trigger search_decision after update of title, background, details on decisions begin
    delete from search where rowid = new.id * 3 + 1;
    insert into search (rowid, kind, title, body) values (new.id * 3 + 1, 'decision', new.title, new.background || ' ' || coalesce(new.details, ''));
  end;
  create trigger search_automation_new after insert on automations begin
    insert into search (rowid, kind, title, body) values (new.id * 3 + 2, 'automation', new.title, new.goal || ' ' || coalesce(new.purpose, ''));
  end;
  create trigger search_automation after update of title, goal, purpose, removed_at on automations begin
    delete from search where rowid = new.id * 3 + 2;
    insert into search (rowid, kind, title, body) select new.id * 3 + 2, 'automation', new.title, new.goal || ' ' || coalesce(new.purpose, '') where new.removed_at is null;
  end;
  insert into search (rowid, kind, title, body) select id * 3, 'task', title, coalesce(result || char(10), '') || goal || coalesce(char(10) || notes, '') from tasks;
  insert into search (rowid, kind, title, body) select id * 3 + 1, 'decision', title, background || ' ' || coalesce(details, '') from decisions;
  insert into search (rowid, kind, title, body) select id * 3 + 2, 'automation', title, goal || ' ' || coalesce(purpose, '') from automations;
  `,
  // Who may log in, who is, and the plugins the operator allowed.
  `
  create table people (
    id text primary key,
    name text,
    operator integer not null default 0,
    password text,
    created_at text not null
  );
  create table invitations (
    person text primary key references people(id) on delete cascade,
    token text not null unique,
    expires_at text not null
  );
  create table logins (
    token text primary key,
    person text not null references people(id) on delete cascade,
    source text not null,
    session text,
    keep text,
    seen_at text not null,
    ends_at text
  );
  create index logins_person on logins(person);

  create table plugins (
    id text primary key,
    version text not null,
    digest text not null,
    source text not null,
    allowed_by text not null,
    allowed_at text not null
  );
  `,
  // What turns have used, by time: the index holds all that `usage.ts` adds up, so the turns themselves are not read. And accounts beside their quotas.
  `
  create index turns_usage on turns(started_at, task_id, agent, model, input_tokens, cached_tokens, output_tokens);

  create table accounts (
    account text primary key,
    held_until text, -- a turn found its quota used up
    credits text
  ) without rowid;
  `,

  // Accounts that do not work, notes, failures in words, questions asked again, worktrees as a default, and since when a checkout is locked.
  `
  alter table accounts add column trouble text; -- why it is held, if not for its quota: {text, since}
  alter table accounts add column failures integer not null default 0; -- in a row, at the provider
  alter table accounts add column failed_at text;

  alter table messages add column wake integer not null default 1; -- 0: a note that starts no turn

  alter table turns add column raw text; -- what the agent printed about its failure, where the diagnostic says it in words
  alter table decisions add column earlier text; -- what was answered when the same was asked before

  alter table spaces add column worktree integer not null default 0; -- tasks get a worktree unless they say otherwise
  alter table locks add column since text not null default '';
  update locks set since = coalesce((select min(started_at) from turns where task_id = locks.task_id), '');
  `,
  // Whose a worktree is, instead of guessing it from its name, and which messages a wait has not heard.
  `
  create table worktrees (
    id integer primary key,
    task_id integer not null references tasks(id),
    checkout text not null,
    path text not null unique, -- within the directory of all worktrees
    branch text not null,
    base text, -- the commit it began from; null for those from before
    mark text not null, -- also beside its branches, in the configuration of the repository
    user text, -- who made it, if not the server's own
    state text not null, -- making, there, gone
    outdated text,
    unique (task_id, checkout)
  );
  create index worktrees_checkout on worktrees(checkout) where state = 'gone';
  insert into worktrees (task_id, checkout, path, branch, mark, user, state)
    select t.id, w.value ->> 'directory', 'task-' || t.id || '/' || iif(w.key > 0, (w.key + 1) || '-', '') || replace(w.value ->> 'directory', rtrim(w.value ->> 'directory', replace(w.value ->> 'directory', '/', '')), ''),
      'tjorch/task-' || t.id, lower(hex(randomblob(8))),
      (select iif(instr(marker, '@'), substr(marker, instr(marker, '@') + 1), null) from turns where task_id = t.id order by seq desc limit 1), 'there'
    from tasks t, json_each(iif(json_valid(t.writes), t.writes, '[]')) w
    where iif(w.type = 'object', w.value ->> 'worktree', 0) = 1 and exists (select 1 from turns where task_id = t.id);

  alter table automation_runs add column marker text; -- of the probe that is running, or of one that may still be
  create index automation_runs_marker on automation_runs(automation_id) where marker is not null;
  create index waits_open on waits(task_id, kind, id) where closed_at is null;
  alter table waits add column after_message integer not null default 0; -- the last message there was when it began
  update waits set after_message = coalesce((select max(m.id) from messages m where m.task_id = waits.task_id and m.created_at < waits.created_at), 0) where closed_at is null;
  `,

  // What is known about a thing outside belongs to a space, so that those of another neither read nor change it.
  `
  create table refs_of_spaces (
    id integer primary key autoincrement,
    space_id text references spaces(id),
    kind text not null,
    ref_id text not null,
    url text,
    title text,
    state text,
    updated_at text not null,
    unique (space_id, kind, ref_id)
  );
  insert into refs_of_spaces (space_id, kind, ref_id, url, title, state, updated_at)
    select distinct t.space_id, r.kind, r.ref_id, r.url, r.title, r.state, r.updated_at from refs r join task_refs x on x.ref = r.id join tasks t on t.id = x.task_id order by r.id;
  create table task_refs_of_spaces (
    task_id integer not null references tasks(id),
    ref integer not null references refs_of_spaces(id),
    primary key (task_id, ref)
  ) without rowid;
  insert into task_refs_of_spaces
    select x.task_id, s.id from task_refs x join refs r on r.id = x.ref join tasks t on t.id = x.task_id join refs_of_spaces s on s.space_id is t.space_id and s.kind = r.kind and s.ref_id = r.ref_id;
  drop table task_refs;
  drop table refs;
  alter table refs_of_spaces rename to refs;
  alter table task_refs_of_spaces rename to task_refs;
  create index task_refs_ref on task_refs(ref, task_id);
  `,

  // Why a task needs a person, for clients that say it in the language of their reader.
  `
  alter table waits add column cause text;
  `,

  // What stands between a thing outside and its end.
  "alter table refs add column details text",

  // Web push: the browsers people want to be told on, what they want to be told, and what each browser was told.
  `
  create table push_devices (
    id integer primary key autoincrement,
    person text not null,
    login text references logins(token) on delete cascade, -- null for who came without one, with the operator token
    endpoint text not null unique,
    p256dh text not null,
    auth text not null,
    label text not null,
    created_at text not null,
    sent_at text,
    problem text,
    failures integer not null default 0,
    quiet_until text
  );
  create index push_devices_person on push_devices(person);
  create index push_devices_login on push_devices(login);
  create table push_settings (
    person text primary key,
    waiting integer not null,
    finished integer not null,
    content integer not null
  );
  create table push_notes (
    id integer primary key,
    device integer not null references push_devices(id) on delete cascade,
    kind text not null,
    about integer not null,
    round integer not null, -- the same thing can come up anew: a question that was put off, a task that is done again. The event it came with, or 0
    task_id integer not null references tasks(id),
    state text not null,
    tries integer not null default 0,
    at text not null,
    unique (device, kind, about, round)
  );
  create index push_notes_task on push_notes(task_id) where state in ('queued', 'sent');
  create index push_notes_due on push_notes(device) where state in ('queued', 'clearing');
  `,

  // Equal attachments are one file, and one can be sent before its task.
  `
  create table attachments_with_hash (
    id integer primary key autoincrement,
    task_id integer references tasks(id), -- null while it waits for the task it is for
    message_id integer references messages(id),
    name text not null,
    media_type text not null,
    size integer not null,
    hash text, -- SHA-256 of the content; null for those from before
    gone integer not null default 0, -- the file was removed; that there was one can still be read
    actor text not null,
    created_at text not null
  );
  insert into attachments_with_hash (id, task_id, message_id, name, media_type, size, actor, created_at) select id, task_id, message_id, name, media_type, size, actor, created_at from attachments;
  drop table attachments;
  alter table attachments_with_hash rename to attachments;
  create index attachments_task on attachments(task_id, id);
  create index attachments_hash on attachments(hash) where gone = 0;
  create index attachments_waiting on attachments(created_at) where task_id is null;
  `,

  // How much was stored on each day, to say how fast it grows.
  "create table storage_days (day text primary key, bytes integer not null) without rowid",

  // Operators are told about the server itself, which is no matter of a task.
  `
  create table push_notes_of_any (
    id integer primary key,
    device integer not null references push_devices(id) on delete cascade,
    kind text not null,
    about integer not null,
    round integer not null,
    task_id integer references tasks(id),
    state text not null,
    tries integer not null default 0,
    at text not null,
    unique (device, kind, about, round)
  );
  insert into push_notes_of_any select id, device, kind, about, round, task_id, state, tries, at from push_notes;
  drop table push_notes;
  alter table push_notes_of_any rename to push_notes;
  create index push_notes_task on push_notes(task_id) where state in ('queued', 'sent');
  create index push_notes_due on push_notes(device) where state in ('queued', 'clearing');
  `,

  // Where agents run: which runner a space, a session, a checkout and an account belong to, and what the runner on this machine keeps itself.
  `
  create table runners (
    id text primary key,
    name text not null,
    rev integer not null default 0, -- the number of its latest record that is stored here
    boot text, -- the start of the runner that wrote that record
    machine text, -- what it said about its machine
    seen_at text
  );
  insert into meta (key, value) values ('runner', lower(hex(randomblob(16)))); -- the one on this machine
  insert into runners (id, name) select value, 'here' from meta where key = 'runner';

  alter table spaces add column runner_id text references runners(id);
  update spaces set runner_id = (select id from runners);
  alter table sessions add column runner_id text references runners(id);
  update sessions set runner_id = (select id from runners);

  alter table tasks add column key text not null default ''; -- goes with its number, which means another task in a copy that was brought back
  update tasks set key = lower(hex(randomblob(8)));

  alter table turns rename column marker to run; -- its name at the runner
  alter table turns add column runner_id text references runners(id);
  alter table turns add column boot text; -- of the machine's runner when the order went out
  alter table turns add column unstarted integer not null default 0; -- its agent never ran
  alter table turns add column stop_at text; -- when it was asked to stop
  update turns set runner_id = (select id from runners), stop_at = iif(stop_requested, coalesce(ended_at, started_at), null);
  alter table turns drop column stop_requested;
  create unique index turns_run on turns(run);

  create table locks_new (
    id integer primary key autoincrement,
    runner_id text not null references runners(id),
    path text not null,
    task_id integer not null references tasks(id),
    admitted integer not null, -- a turn of the task runs or is being prepared there
    used integer not null default 0, -- a turn has run there, so there may be work that is not committed
    since text not null default '',
    unique (runner_id, path, task_id)
  );
  insert into locks_new select id, (select id from runners), path, task_id, admitted, used, since from locks;
  drop table locks;
  alter table locks_new rename to locks;
  create unique index locks_admitted on locks(runner_id, path) where admitted = 1;

  create table quotas_new (
    runner_id text not null references runners(id),
    account text not null,
    window text not null,
    used real not null,
    reset_at text,
    seen_at text not null,
    primary key (runner_id, account, window)
  ) without rowid;
  insert into quotas_new select (select id from runners), account, window, used, reset_at, seen_at from quotas;
  drop table quotas;
  alter table quotas_new rename to quotas;

  create table accounts_new (
    id integer primary key,
    runner_id text not null references runners(id),
    account text not null,
    held_until text, -- a turn found its quota used up
    credits text,
    trouble text, -- why it is held, if not for its quota: {text, since}
    failures integer not null default 0, -- in a row, at the provider
    failed_at text,
    unique (runner_id, account)
  );
  insert into accounts_new (runner_id, account, held_until, credits, trouble, failures, failed_at)
    select (select id from runners), account, held_until, credits, trouble, failures, failed_at from accounts;
  drop table accounts;
  alter table accounts_new rename to accounts;

  -- What a runner writes down: the latest state of every run, of every account and of its machine, numbered as they changed.
  create table runner_records (
    kind text not null, -- run, account, machine
    name text not null,
    rev integer not null unique,
    body text not null,
    primary key (kind, name)
  ) without rowid;
  create table runner_boots (
    first integer primary key, -- the number of the first record this start of the runner wrote
    boot text not null
  );
  -- The agents of the turns that are open now belong to a server that has ended: the runner ends what is left of them when it starts.
  insert into runner_records (kind, name, rev, body)
    select 'run', n.run, row_number() over (order by n.id), json_object('task', json_object('id', t.id, 'key', t.key), 'mark', n.run, 'places', json('[]'), 'resume', null, 'phase', 'begun', 'at', 0,
      'nativeId', null, 'usage', null, 'contextTokens', null, 'silentSince', null, 'left', null, 'outcome', null)
    from turns n join tasks t on t.id = n.task_id where n.ended_at is null;
  insert into runner_boots (first, boot) select 1, 'before' from runner_records limit 1;
  `,
  // The runner keeps its worktrees among its records. It says at its next connection which ones there are.
  `
  insert into runner_records (kind, name, rev, body)
    select 'tree', t.key || '/' || w.checkout, (select coalesce(max(rev), 0) from runner_records) + row_number() over (order by w.id),
      json_object('task', json_object('id', t.id, 'key', t.key), 'checkout', w.checkout, 'path', w.path, 'branch', w.branch, 'base', w.base, 'outdated', w.outdated, 'mark', w.mark, 'user', w.user,
        'state', w.state, 'over', json(iif(t.finished_at is null, 'false', 'true')), 'uncommitted', 0, 'why', null, 'at', 0)
    from worktrees w join tasks t on t.id = w.task_id;
  insert into runner_boots (first, boot) select 1, 'before' where exists (select 1 from runner_records) and not exists (select 1 from runner_boots);
  drop table worktrees;
  create table worktrees (
    task_id integer not null references tasks(id),
    checkout text not null,
    runner_id text not null references runners(id),
    path text not null, -- within the directory of all worktrees of the runner
    branch text not null,
    base text, -- the commit it began from; null for those from before
    outdated text,
    state text not null, -- making, there, gone
    over integer not null, -- the runner knows that the task is over
    uncommitted integer not null,
    why text, -- it stays although the task is over
    primary key (task_id, checkout, runner_id)
  ) without rowid;
  `,

  // Agents answer to their runner: it knows their tokens, and has seen their notes before it passes an ending on.
  `
    alter table turns drop column token_hash;
    alter table turns drop column notes_saved;
    -- What the agent chose while the server could not be reached, and why it cannot have it: {ending, why}.
    alter table turns add column refused text;
  `,

  // Agents and docks are what a runner says there is on its machine; it says so again when it starts.
  `
    update runners set machine = null;
  `,

  // A probe is a run of its runner, as a turn is. The processes of those that ran until now end with the start of the runner.
  `
    insert into runner_records (kind, name, rev, body)
      select 'run', marker, (select coalesce(max(rev), 0) from runner_records) + row_number() over (order by id), json_object('purpose', 'probe', 'task', null, 'mark', marker, 'places', json('[]'), 'resume', null, 'phase', 'begun', 'at', 0,
        'nativeId', null, 'usage', null, 'contextTokens', null, 'silentSince', null, 'left', null, 'notes', null, 'ending', null, 'outcome', null)
      from automation_runs where marker is not null;
    insert into runner_boots (first, boot) select 1, 'before' where exists (select 1 from runner_records) and not exists (select 1 from runner_boots);
    alter table automation_runs add column run text; -- the name of its probe at the runner
    alter table automation_runs add column runner_id text references runners(id);
    alter table automation_runs add column boot text; -- of the runner when the order went out
    alter table automation_runs add column started_by text; -- who started it by hand
    update automation_runs set outcome = iif(attempts > 1 or slot like 'manual:%', 'error', 'due'), output = iif(attempts > 1 or slot like 'manual:%', 'the server stopped during this run', null) where outcome = 'running';
    drop index automation_runs_marker;
    alter table automation_runs drop column marker;
    create unique index automation_runs_run on automation_runs(run);
    create index runner_records_probes on runner_records(rev) where kind = 'run' and body ->> 'purpose' = 'probe';
  `,
  // So is a terminal.
  `
    insert into runner_records (kind, name, rev, body)
      select 'run', terminal_marker, (select coalesce(max(rev), 0) from runner_records) + row_number() over (order by id), json_object('purpose', 'terminal', 'task', null, 'mark', terminal_marker, 'places', json('[]'), 'resume', native_id, 'phase', 'begun', 'at', 0,
        'nativeId', null, 'usage', null, 'contextTokens', null, 'silentSince', null, 'left', null, 'notes', null, 'ending', null, 'outcome', null)
      from sessions where terminal_marker is not null;
    insert into runner_boots (first, boot) select 1, 'before' where exists (select 1 from runner_records) and not exists (select 1 from runner_boots);
    alter table sessions drop column terminal_marker;
    drop index runner_records_probes;
    create index runner_records_others on runner_records(rev) where kind = 'run' and body ->> 'purpose' <> 'turn';
    create table terminals (
      run text primary key, -- its name at the runner
      session_id integer not null unique references sessions(id),
      runner_id text not null references runners(id),
      stop_at text, -- when its end was ordered
      left text -- why it does not count as ended although its program has
    );
  `,

  // Runners on other machines: each is known by its key, and a person has vouched for it with a code.
  `
    alter table runners add column key text; -- the public half of it; null for one that has only ever been part of this server
    alter table runners add column paired_at text;
    alter table runners add column revoked_at text;
    alter table runners add column replaced_at text; -- its machine has begun anew; what it had not handed over may be gone
    create unique index runners_key on runners(key);
    create table runner_invites (
      code text primary key, -- hashed
      name text,
      replaces text references runners(id),
      by text not null,
      until text not null,
      key text -- of the machine that has used it, which may ask again
    ) without rowid;
    update runners set machine = null; -- it says more of itself now, and does so whenever its runner starts
  `,

  // A command line can be logged in, not only a browser.
  `
    alter table logins add column device text; -- what the machine of that command line is called; null for a browser
  `,

  // A task can go to another machine. What it leaves behind is told to its agent there.
  `
    create table left_behind (
      task_id integer not null references tasks(id),
      runner_id text not null references runners(id),
      directory text not null,
      branch text,
      uncommitted integer, -- files; null: nobody could look
      unpushed integer, -- commits that are at no remote; null: nobody could look
      primary key (task_id, runner_id, directory)
    ) without rowid;
  `,

  // The evidence of a question is kept with the question only.
  `
    update turns set ending = json_remove(ending, '$.decision.evidence') where ended_at is not null and json_valid(ending);
  `,
];

const SERVER: DatabaseKind = { applicationId: 0x746a6f72 /* "tjor" */, migrations: MIGRATIONS, prepare: (db, found) => (found === 1 ? takeOutUnreadable(db) : () => {}) };

/** Why this version cannot work with a database, null if it can. */
export function whyUnreadable(db: DatabaseSync, { applicationId, migrations }: DatabaseKind = SERVER): string | null {
  const pragma = (name: string) => Number(Object.values(db.prepare(`pragma ${name}`).get()!)[0]);
  const schema = pragma("user_version");
  if (schema > 0 && pragma("application_id") !== applicationId) return "it is from the first published source of tjorch or from another program, and nothing in it can be carried over. Keep the file if you want to look something up, and start with a new data directory (TJORCH_HOME)";
  if (schema > migrations.length) return `it was written by a newer version of tjorch (schema ${schema}, this one knows ${migrations.length}). Update tjorch, or bring back the copy that was made before the update`;
  return null;
}

/** Opens (and migrates) a tjorch database. Use ":memory:" in tests. `beforeMigration` is called when one is about to change, with the numbers of its new schema and of the one it has, 0 for an empty one; what it throws keeps it as it is. */
export function openDb(path: string, beforeMigration?: (schema: number, found: number) => void, kind: DatabaseKind = SERVER): DatabaseSync {
  const { applicationId, migrations } = kind;
  const db = new DatabaseSync(path, { timeout: 5000 });
  const problem = whyUnreadable(db, kind);
  if (problem) {
    db.close();
    throw new Error(`cannot use ${path}: ${problem}`);
  }
  // Foreign keys are a per-connection setting in SQLite; without this line they are not enforced.
  db.exec("pragma journal_mode = WAL; pragma foreign_keys = ON");
  const found = Number(db.prepare("pragma user_version").get()!.user_version);
  if (found < migrations.length) {
    beforeMigration?.(migrations.length, found);
    db.exec("begin immediate");
    try {
      const finish = kind.prepare?.(db, found);
      for (const migration of migrations.slice(found)) db.exec(migration);
      finish?.();
      db.exec(`pragma application_id = ${applicationId}; pragma user_version = ${migrations.length}`);
      db.exec("commit");
    } catch (err) {
      db.exec("rollback");
      throw err;
    }
  }
  return db;
}

/** What the migrations read as JSON in a database of schema 1: the type, what stands in for a value that is none, and the column its text belongs in afterwards. */
const READ_AS_JSON = [
  ["tasks", "context", "object", "{}", "docks"],
  ["automations", "context", "object", "{}", "docks"],
  ["decisions", "options", "array", "[]", "options"],
  ["decisions", "answer", "object", null, "answer"],
  ["turns", "ending", "object", null, "ending"],
] as const;

/** One value that cannot be read must not keep the server from starting for ever. It is put back as it was, where `mend` finds it and hands its task to a person. */
function takeOutUnreadable(db: DatabaseSync): () => void {
  db.exec("update decisions set risk = json_object('level', 'unknown', 'text', risk) where risk is not null and not json_valid(risk)"); // becomes part of a text
  const taken = READ_AS_JSON.flatMap(([table, column, type, instead, to]) => {
    const rows = db.prepare(`select id, ${column} was from ${table} where ${column} is not null and case when json_valid(${column}) then json_type(${column}) != '${type}' else 1 end`).all() as Array<{ id: number; was: string }>;
    for (const { id } of rows) db.prepare(`update ${table} set ${column} = ? where id = ?`).run(instead, id);
    return rows.map(({ id, was }) => () => db.prepare(`update ${table} set ${to} = ? where id = ?`).run(was, id));
  });
  return () => taken.forEach((put) => put());
}
