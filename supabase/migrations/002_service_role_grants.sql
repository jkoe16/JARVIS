-- Newer Supabase projects do not grant table access to API roles automatically.
-- Give the server's key (service_role) access to the JARVIS tables and functions. Safe to re-run.
grant usage on schema public to service_role;
grant select, insert, update, delete on table conversations, messages, memories to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function search_memories(text, text, text, int) to service_role;
grant execute on function search_messages(text, text, int) to service_role;
