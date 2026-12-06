-- JARVIS task execution history (additive only: existing tables and data are not changed).
-- Apply once: Supabase > SQL Editor > paste > Run. Safe to re-run.
-- Without this table, JARVIS still runs tasks but keeps the history only until the server restarts.

create table if not exists action_runs (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  command text not null check (char_length(command) <= 500),
  intent text not null default 'action',
  goal text not null default '',
  status text not null check (status in ('pending', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'rejected')),
  needs_approval boolean not null default false,
  steps jsonb not null default '[]',
  report text not null default '',
  created_at timestamptz not null default now(),
  executed_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists action_runs_user_idx on action_runs (user_id, created_at desc);

drop trigger if exists action_runs_updated_at on action_runs;
create trigger action_runs_updated_at before update on action_runs for each row execute function set_updated_at();

alter table action_runs enable row level security;
grant select, insert, update, delete on table action_runs to service_role;
