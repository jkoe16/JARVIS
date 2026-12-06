-- JARVIS project intelligence (additive only: existing tables and data are not changed).
-- Apply once: Supabase > SQL Editor > paste > Run. Safe to re-run.

create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  name text not null check (char_length(name) between 1 and 60),
  status text not null default 'active' check (status in ('active', 'on_hold', 'done')),
  summary text not null default '' check (char_length(summary) <= 500),
  last_work text not null default '' check (char_length(last_work) <= 300),
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists projects_user_name_idx on projects (user_id, lower(name));

create table if not exists project_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  project_id uuid not null references projects (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  status text not null default 'todo' check (status in ('todo', 'doing', 'done', 'on_hold')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists project_tasks_idx on project_tasks (user_id, project_id, status);
create unique index if not exists project_tasks_dedupe_idx on project_tasks (project_id, lower(title));

-- Decisions are never deleted: a changed decision is kept as 'superseded' and points to its replacement.
create table if not exists project_decisions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  project_id uuid not null references projects (id) on delete cascade,
  decision text not null check (char_length(decision) between 1 and 300),
  status text not null default 'active' check (status in ('active', 'superseded')),
  superseded_by uuid references project_decisions (id) on delete set null,
  decided_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists project_decisions_idx on project_decisions (user_id, project_id, status, decided_at desc);

drop trigger if exists projects_updated_at on projects;
create trigger projects_updated_at before update on projects for each row execute function set_updated_at();
drop trigger if exists project_tasks_updated_at on project_tasks;
create trigger project_tasks_updated_at before update on project_tasks for each row execute function set_updated_at();
drop trigger if exists project_decisions_updated_at on project_decisions;
create trigger project_decisions_updated_at before update on project_decisions for each row execute function set_updated_at();

alter table projects enable row level security;
alter table project_tasks enable row level security;
alter table project_decisions enable row level security;

grant select, insert, update, delete on table projects, project_tasks, project_decisions to service_role;
