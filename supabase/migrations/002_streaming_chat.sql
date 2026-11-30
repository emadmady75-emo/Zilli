begin;
create table mared_private.chat_turns (
  user_id uuid primary key references auth.users(id) on delete cascade,
  turn_id uuid not null, expires_at timestamptz not null
);
alter table mared_private.chat_turns enable row level security;
revoke all on mared_private.chat_turns from public, anon, authenticated;

create function public.begin_chat(p_id uuid,p_mode text,p_content text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := auth.uid(); last_role text; msg public.messages%rowtype;
begin
  if uid is null or not exists (select 1 from public.user_profiles where user_id=uid and onboarding_completed) then
    return jsonb_build_object('status','unauthorized');
  end if;
  if p_id is null or p_mode is null or p_mode not in ('first_encounter','message','retry') or
     (p_mode='message' and (p_content is null or char_length(btrim(p_content)) not between 1 and 4000)) then
    return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists (select 1 from mared_private.chat_turns where user_id=uid and expires_at>now()) then return jsonb_build_object('status','busy'); end if;
  if p_mode<>'message' then
    select role into last_role from public.messages where user_id=uid order by created_at desc,id desc limit 1;
    if p_mode='first_encounter' and last_role is not null then return jsonb_build_object('status','not_empty'); end if;
    if p_mode='retry' and last_role is distinct from 'user' then return jsonb_build_object('status','nothing_to_retry'); end if;
  else
    insert into public.messages(user_id,role,content) values(uid,'user',p_content) returning * into msg;
  end if;
  insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,now()+interval '75 seconds')
    on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
  return jsonb_build_object('status','ok','message',case when msg.id is not null then to_jsonb(msg)-'user_id' end);
end $$;

create function public.finish_chat(p_id uuid,p_content text,p_mood text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := auth.uid(); msg public.messages%rowtype;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.chat_turns where user_id=uid and turn_id=p_id and expires_at>now();
  if not found or p_content is null then return null; end if;
  if p_mood is null or p_mood not in ('anchor','copilot','nudge','playful') or char_length(btrim(p_content)) not between 1 and 4000 then
    raise exception 'Invalid reply' using errcode='22023';
  end if;
  insert into public.messages(user_id,role,content,mood_tag) values(uid,'assistant',p_content,p_mood) returning * into msg;
  return to_jsonb(msg)-'user_id';
end $$;

create or replace function public.wipe_user_memory() returns void language plpgsql security definer set search_path='' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.chat_turns where user_id=uid;
  delete from public.messages where user_id=uid;
  delete from public.open_loops where user_id=uid;
  delete from public.secrets_vault where user_id=uid;
  delete from public.blind_spots where user_id=uid;
  update public.identity_profile set bio_summary='',vibe_style='friendly_bold',life_pace='balanced',core_traits='{}'::jsonb where user_id=uid;
end $$;
revoke all on function public.begin_chat(uuid,text,text),public.finish_chat(uuid,text,text) from public,anon,authenticated;
grant execute on function public.begin_chat(uuid,text,text),public.finish_chat(uuid,text,text) to authenticated;
commit;
