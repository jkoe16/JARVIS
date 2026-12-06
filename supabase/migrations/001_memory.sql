-- JARVIS long-term memory (Supabase Free tier friendly).
-- Apply once: Supabase dashboard > SQL Editor > paste this file > Run.
-- Every row carries user_id; the server always filters by it. RLS is on with no
-- policies, so only the server's service-role key can read or write these tables.

create extension if not exists pg_trgm;

-- Chat sessions. project '' = no project.
create table if not exists conversations (
  id uuid primary key,
  user_id text not null,
  project text not null default '',
  title text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists conversations_user_idx on conversations (user_id, updated_at desc);

-- Chat messages. Only new messages are inserted (never the whole history again).
create table if not exists messages (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references conversations (id) on delete cascade,
  user_id text not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  provider text,
  created_at timestamptz not null default now()
);
create index if not exists messages_conv_idx on messages (conversation_id, id);
create index if not exists messages_user_idx on messages (user_id, created_at desc);
create index if not exists messages_trgm_idx on messages using gin (content gin_trgm_ops);

-- Long-term memories. project '' = applies everywhere.
create table if not exists memories (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  project text not null default '',
  type text not null check (type in ('profile', 'preference', 'fact', 'task', 'project')),
  content text not null check (char_length(content) between 1 and 500),
  importance smallint not null default 3 check (importance between 1 and 5),
  source text not null check (source in ('auto', 'user_request', 'manual')),
  conversation_id uuid references conversations (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists memories_dedupe_idx on memories (user_id, project, lower(content));
create index if not exists memories_user_idx on memories (user_id, project, importance desc);
create index if not exists memories_trgm_idx on memories using gin (content gin_trgm_ops);

create or replace function set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists memories_updated_at on memories;
create trigger memories_updated_at before update on memories for each row execute function set_updated_at();
drop trigger if exists conversations_updated_at on conversations;
create trigger conversations_updated_at before update on conversations for each row execute function set_updated_at();

alter table conversations enable row level security;
alter table messages enable row level security;
alter table memories enable row level security;

-- Memories most related to a text (trigram word similarity; works for Korean).
create or replace function search_memories(p_user text, p_query text, p_project text, p_limit int default 10)
returns table (id uuid, project text, type text, content text, importance smallint, score real)
language sql stable as $$
  select m.id, m.project, m.type, m.content, m.importance,
         greatest(word_similarity(p_query, m.content), word_similarity(m.content, p_query)) as score
  from memories m
  where m.user_id = p_user and (m.project = '' or m.project = coalesce(p_project, ''))
  order by score desc, m.importance desc, m.updated_at desc
  limit p_limit
$$;

-- Past messages containing a text.
create or replace function search_messages(p_user text, p_query text, p_limit int default 20)
returns table (conversation_id uuid, title text, project text, role text, content text, created_at timestamptz)
language sql stable as $$
  select msg.conversation_id, c.title, c.project, msg.role, msg.content, msg.created_at
  from messages msg join conversations c on c.id = msg.conversation_id
  where msg.user_id = p_user and c.user_id = p_user and msg.content ilike '%' || p_query || '%'
  order by msg.created_at desc
  limit p_limit
$$;

-- Functions are for the server only.
revoke execute on function search_memories(text, text, text, int) from public, anon, authenticated;
revoke execute on function search_messages(text, text, int) from public, anon, authenticated;
grant usage on schema public to service_role;
grant select, insert, update, delete on table conversations, messages, memories to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function search_memories(text, text, text, int) to service_role;
grant execute on function search_messages(text, text, int) to service_role;
