-- JARVIS reminders (additive only: existing tables and data are not changed).
-- Apply once: Supabase > SQL Editor > paste > Run. Safe to re-run.
-- Without this table, reminders still work but are kept only until the server restarts.

create table if not exists reminders (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  text text not null check (char_length(text) <= 200),
  due_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists reminders_user_due_idx on reminders (user_id, status, due_at);

drop trigger if exists reminders_updated_at on reminders;
create trigger reminders_updated_at before update on reminders for each row execute function set_updated_at();

alter table reminders enable row level security;
grant select, insert, update, delete on table reminders to service_role;
