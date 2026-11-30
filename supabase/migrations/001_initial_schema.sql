begin;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema mared_private;
revoke all on schema mared_private from public, anon, authenticated;

create table public.user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null check (char_length(btrim(nickname)) between 1 and 60),
  preferred_language text not null default 'ar' check (preferred_language in ('ar','en')),
  preferred_theme text not null default 'dark' check (preferred_theme in ('dark','light')),
  biometrics_enabled boolean not null default false,
  onboarding_completed boolean not null default false,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table public.companion_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  companion_name text not null default 'مارد' check (char_length(btrim(companion_name)) between 1 and 60),
  companion_gender text not null default 'male' check (companion_gender in ('male','female')),
  avatar_preset text not null default 'mared_classic',
  aura_color text not null default '#6366F1' check (aura_color in ('#6366F1','#10B981','#F59E0B','#F43F5E')),
  updated_at timestamptz not null default now(),
  check ((companion_gender = 'male' and avatar_preset in ('mared_classic','mared_echo')) or
         (companion_gender = 'female' and avatar_preset in ('nour_classic','nour_echo')))
);
create table public.identity_profile (
  user_id uuid primary key references auth.users(id) on delete cascade,
  bio_summary text not null default '', vibe_style text not null default 'friendly_bold',
  life_pace text not null default 'balanced' check (life_pace in ('calm','balanced','fast')),
  core_traits jsonb not null default '{}'::jsonb check (jsonb_typeof(core_traits) = 'object'),
  updated_at timestamptz not null default now()
);
create table public.open_loops (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  topic text not null, context text, status text not null default 'open' check (status in ('open','resolved')),
  follow_up_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table public.secrets_vault (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null, content text not null, tags text[] not null default '{}',
  created_at timestamptz not null default now()
);
create table public.blind_spots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  area text not null, priority integer not null default 1 check (priority > 0),
  resolved boolean not null default false, created_at timestamptz not null default now()
);
create table public.messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null check (char_length(btrim(content)) between 1 and 4000),
  mood_tag text not null default 'neutral', created_at timestamptz not null default now()
);
create table mared_private.privacy_locks (
  user_id uuid primary key references auth.users(id) on delete cascade,
  pin_hash text not null, attempts integer not null default 0, blocked_until timestamptz
);
create table mared_private.passkeys (
  user_id uuid primary key references mared_private.privacy_locks(user_id) on delete cascade,
  credential_id text not null, public_key text not null, sign_count bigint not null check (sign_count between 0 and 4294967295)
);
create table mared_private.passkey_challenges (
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null, kind text not null check (kind in ('enroll','unlock')), challenge text not null,
  expires_at timestamptz not null default now()+interval '2 minutes', primary key (user_id,session_id,kind)
);
create index messages_owner_timeline on public.messages(user_id,created_at desc,id desc);
create index open_loops_owner_followup on public.open_loops(user_id,status,follow_up_at);
create index vault_owner on public.secrets_vault(user_id);
create index blind_spots_owner_radar on public.blind_spots(user_id,resolved,priority);

do $$
declare obj regclass;
begin
  foreach obj in array array['public.user_profiles'::regclass,'public.companion_settings'::regclass,
      'public.identity_profile'::regclass,'public.open_loops'::regclass,'public.secrets_vault'::regclass,
      'public.blind_spots'::regclass,'public.messages'::regclass,'mared_private.privacy_locks'::regclass,
      'mared_private.passkeys'::regclass,'mared_private.passkey_challenges'::regclass] loop
    execute format('alter table %s enable row level security',obj);
    execute format('revoke all on %s from public, anon, authenticated',obj);
    execute format('create policy owner_access on %s for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id)',obj);
  end loop;
end $$;
grant select on public.user_profiles, public.companion_settings to authenticated;
grant update (preferred_language,preferred_theme) on public.user_profiles to authenticated;
grant select, update on public.identity_profile to authenticated;
grant select, insert, update, delete on public.open_loops, public.blind_spots, public.messages to authenticated;
-- secrets_vault stays inaccessible to app roles until a scoped access design is introduced.

create function mared_private.touch_updated_at() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;
do $$
declare obj regclass;
begin
  foreach obj in array array['public.user_profiles'::regclass,'public.companion_settings'::regclass,
      'public.identity_profile'::regclass,'public.open_loops'::regclass] loop
    execute format('create trigger touch_updated_at before update on %s for each row execute function mared_private.touch_updated_at()',obj);
  end loop;
end $$;

create function public.complete_onboarding(p_nickname text,p_name text,p_gender text,p_avatar text,p_aura text,p_language text,p_theme text,p_pin text)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_pin is not null and p_pin !~ '^[0-9]{4}$' then raise exception 'Invalid PIN' using errcode = '22023'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,17));
  if exists(select 1 from public.user_profiles where user_id=uid and onboarding_completed) then
    raise exception 'Already onboarded' using errcode = '23505';
  end if;
  insert into public.user_profiles(user_id,nickname,preferred_language,preferred_theme,onboarding_completed)
    values(uid,btrim(p_nickname),p_language,p_theme,true)
    on conflict(user_id) do update set nickname=excluded.nickname, preferred_language=excluded.preferred_language,
      preferred_theme=excluded.preferred_theme,onboarding_completed=true;
  insert into public.companion_settings(user_id,companion_name,companion_gender,avatar_preset,aura_color)
    values(uid,btrim(p_name),p_gender,p_avatar,p_aura);
  insert into public.identity_profile(user_id) values(uid) on conflict do nothing;
  if p_pin is not null then
    insert into mared_private.privacy_locks(user_id,pin_hash) values(uid,extensions.crypt(p_pin,extensions.gen_salt('bf',10)));
  end if;
end $$;

create function public.save_companion(p_nickname text,p_name text,p_gender text,p_avatar text,p_aura text)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  update public.user_profiles set nickname=btrim(p_nickname) where user_id=uid and onboarding_completed;
  if not found then raise exception 'Onboarding required' using errcode = '22023'; end if;
  update public.companion_settings set companion_name=btrim(p_name),companion_gender=p_gender,avatar_preset=p_avatar,aura_color=p_aura where user_id=uid;
  if not found then raise exception 'Companion not found' using errcode = '22023'; end if;
end $$;

create function public.has_privacy_pin() returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from mared_private.privacy_locks where user_id=auth.uid());
$$;

create function public.verify_privacy_pin(p_pin text) returns text language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); rec mared_private.privacy_locks%rowtype;
begin
  if uid is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into rec from mared_private.privacy_locks where user_id=uid for update;
  if not found then return 'unset'; end if;
  if rec.blocked_until > now() then return 'blocked'; end if;
  if p_pin is not null and p_pin ~ '^[0-9]{4}$' and extensions.crypt(p_pin,rec.pin_hash)=rec.pin_hash then
    update mared_private.privacy_locks set attempts=0,blocked_until=null where user_id=uid;
    return 'ok';
  end if;
  rec.attempts := case when rec.blocked_until is not null then 1 else rec.attempts + 1 end;
  update mared_private.privacy_locks set attempts=rec.attempts,
    blocked_until=case when rec.attempts>=5 then now()+interval '15 minutes' else null end where user_id=uid;
  return 'invalid';
end $$;

create function public.change_privacy_pin(p_current text,p_new text) returns text language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); verdict text;
begin
  if uid is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_new is not null and p_new !~ '^[0-9]{4}$' then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,17));
  if not exists(select 1 from public.user_profiles where user_id=uid and onboarding_completed) then
    raise exception 'Onboarding required' using errcode = '22023';
  end if;
  verdict := public.verify_privacy_pin(p_current);
  if verdict not in ('ok','unset') then return verdict; end if;
  if p_new is null then
    delete from mared_private.privacy_locks where user_id=uid;
    update public.user_profiles set biometrics_enabled=false where user_id=uid;
  else
    insert into mared_private.privacy_locks(user_id,pin_hash) values(uid,extensions.crypt(p_new,extensions.gen_salt('bf',10)))
      on conflict(user_id) do update set pin_hash=excluded.pin_hash,attempts=0,blocked_until=null;
  end if;
  return 'ok';
end $$;

create function public.put_passkey_challenge(p_session uuid,p_kind text,p_challenge text) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or p_session is null or (auth.jwt()->>'session_id') is distinct from p_session::text
    or p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{32,128}$' then
    raise exception 'Invalid challenge' using errcode='22023'; end if;
  delete from mared_private.passkey_challenges where user_id=uid and expires_at<=now();
  insert into mared_private.passkey_challenges(user_id,session_id,kind,challenge) values(uid,p_session,p_kind,p_challenge)
    on conflict(user_id,session_id,kind) do update set challenge=excluded.challenge,expires_at=excluded.expires_at;
end $$;

create function public.take_passkey_challenge(p_session uuid,p_kind text) returns text
language sql security definer set search_path = '' as $$
  delete from mared_private.passkey_challenges
    where user_id=auth.uid() and session_id=p_session and p_session::text=(auth.jwt()->>'session_id')
      and kind=p_kind and expires_at>now() returning challenge;
$$;

create function public.get_passkey() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id',credential_id,'key',public_key,'counter',sign_count) from mared_private.passkeys where user_id=auth.uid();
$$;

create function public.save_passkey(p_pin text,p_id text,p_key text,p_count bigint) returns text
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); verdict text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  verdict := public.verify_privacy_pin(p_pin);
  if verdict <> 'ok' then return verdict; end if;
  if p_id is null or p_key is null or char_length(p_id)>2048 or char_length(p_key)>8192 or p_id !~ '^[A-Za-z0-9_-]+$' or p_key !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'Invalid credential' using errcode='22023'; end if;
  insert into mared_private.passkeys(user_id,credential_id,public_key,sign_count) values(uid,p_id,p_key,p_count)
    on conflict(user_id) do update set credential_id=excluded.credential_id,public_key=excluded.public_key,sign_count=excluded.sign_count;
  update public.user_profiles set biometrics_enabled=true where user_id=uid;
  return 'ok';
end $$;

create function public.remove_passkey(p_pin text) returns text language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); verdict text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  verdict := public.verify_privacy_pin(p_pin);
  if verdict <> 'ok' then return verdict; end if;
  delete from mared_private.passkeys where user_id=uid;
  update public.user_profiles set biometrics_enabled=false where user_id=uid;
  return 'ok';
end $$;

create function public.advance_passkey(p_id text,p_old bigint,p_count bigint) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update mared_private.passkeys set sign_count=p_count where user_id=auth.uid() and credential_id=p_id
    and sign_count=p_old and (p_count>p_old or (p_count=0 and p_old=0));
  return found;
end $$;

create function public.wipe_user_memory() returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  delete from public.messages where user_id=uid;
  delete from public.open_loops where user_id=uid;
  delete from public.secrets_vault where user_id=uid;
  delete from public.blind_spots where user_id=uid;
  update public.identity_profile set bio_summary='',vibe_style='friendly_bold',life_pace='balanced',core_traits='{}'::jsonb where user_id=uid;
end $$;

do $$
declare obj regprocedure;
begin
  foreach obj in array array['public.complete_onboarding(text,text,text,text,text,text,text,text)'::regprocedure,
    'public.save_companion(text,text,text,text,text)'::regprocedure,'public.has_privacy_pin()'::regprocedure,
    'public.verify_privacy_pin(text)'::regprocedure,'public.change_privacy_pin(text,text)'::regprocedure,
    'public.wipe_user_memory()'::regprocedure,'public.put_passkey_challenge(uuid,text,text)'::regprocedure,
    'public.take_passkey_challenge(uuid,text)'::regprocedure,'public.get_passkey()'::regprocedure,
    'public.save_passkey(text,text,text,bigint)'::regprocedure,'public.remove_passkey(text)'::regprocedure,
    'public.advance_passkey(text,bigint,bigint)'::regprocedure] loop
    execute format('revoke all on function %s from public, anon, authenticated',obj);
    execute format('grant execute on function %s to authenticated',obj);
  end loop;
end $$;
commit;
