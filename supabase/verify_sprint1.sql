-- Read-only post-migration check. Expect 7, 7, 3, 3, true, false, false.
select
  count(*) filter (where n.nspname='public') as public_tables,
  count(*) filter (where n.nspname='public' and c.relrowsecurity) as public_tables_with_rls,
  count(*) filter (where n.nspname='mared_private') as private_tables,
  count(*) filter (where n.nspname='mared_private' and c.relrowsecurity) as private_tables_with_rls,
  has_function_privilege('authenticated','public.wipe_user_memory()','EXECUTE') as owner_role_can_call_wipe,
  has_function_privilege('anon','public.wipe_user_memory()','EXECUTE') as anon_can_call_wipe,
  has_table_privilege('authenticated','public.secrets_vault','SELECT') as owner_role_can_read_vault
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
where c.relkind='r' and (
  (n.nspname='public' and c.relname in ('user_profiles','companion_settings','identity_profile','open_loops','secrets_vault','blind_spots','messages'))
  or (n.nspname='mared_private' and c.relname in ('privacy_locks','passkeys','passkey_challenges'))
);
