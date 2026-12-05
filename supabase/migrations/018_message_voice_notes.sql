begin;

-- Search cards contain display-only HTTPS links, never fetched by the database.
create function mared_private.valid_search_sources(p_sources jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare item jsonb;
begin
  if jsonb_typeof(p_sources) is distinct from 'array' or pg_column_size(p_sources)>32768 then return false; end if;
  if jsonb_array_length(p_sources)>14 then return false; end if;
  for item in select jsonb_array_elements(p_sources) loop
    if jsonb_typeof(item) is distinct from 'object' or item- 'title' - 'url'<>'{}'::jsonb
      or jsonb_typeof(item->'title') is distinct from 'string' or jsonb_typeof(item->'url') is distinct from 'string'
      or char_length(item->>'title') not between 1 and 256 or btrim(item->>'title')='' or item->>'title' ~ '[[:cntrl:]]'
      or char_length(item->>'url')>1024 or item->>'url' ~ '[[:cntrl:][:space:]]' or strpos(item->>'url',chr(92))>0
      or item->>'url' !~* '^https://[a-z0-9][-a-z0-9.]*[a-z0-9.]([/?#]|$)' then return false; end if;
  end loop;
  return true;
end $$;

alter table public.messages
  add column voice_note boolean not null default false,
  add column search_sources jsonb not null default '[]'::jsonb,
  add constraint messages_search_sources_valid check (mared_private.valid_search_sources(search_sources)
    and (search_sources='[]'::jsonb or (role='assistant' and not voice_note)));
alter table public.companion_settings add column surprise_voice_notes boolean not null default true;

-- Extend begin_chat_reply in place through a shared path. Set the marker only on
-- a newly inserted row; a repeated client message ID or retry reads its original marker.
create function public.begin_chat_note(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_reply_to_message_id uuid,
  p_voice_note boolean,p_attachments jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); latest public.messages%rowtype; msg public.messages%rowtype; preview text;
begin
  if uid is null or not exists(select 1 from public.user_profiles p where p.user_id=uid and p.onboarding_completed) then return jsonb_build_object('status','unauthorized'); end if;
  if p_id is null or p_mode is null or p_mode not in ('first_encounter','message','retry') or not public.valid_message_attachments(p_attachments) then return jsonb_build_object('status','invalid'); end if;
  if p_mode='message' then
    if p_message_id is null or p_content is null or char_length(btrim(p_content))>4000
      or (btrim(p_content)='' and (p_content<>'' or p_attachments='[]'::jsonb))
      or (p_voice_note is true and (btrim(p_content)='' or p_attachments<>'[]'::jsonb))
      or exists(select 1 from jsonb_array_elements(p_attachments) item where split_part(item->>'storagePath','/',1)<>uid::text) then return jsonb_build_object('status','invalid'); end if;
  elsif p_attachments<>'[]'::jsonb or (p_mode='first_encounter' and p_reply_to_message_id is not null) then
    return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.chat_turns where user_id=uid and expires_at>now()) then return jsonb_build_object('status','busy'); end if;
  select m.* into latest from public.messages m where m.user_id=uid order by m.created_at desc,m.id desc limit 1;
  if p_mode='first_encounter' then
    if latest.id is not null then return jsonb_build_object('status','not_empty'); end if;
  elsif p_mode='retry' or latest.id=p_message_id then
    if latest.role is distinct from 'user' or (p_message_id is not null and latest.id<>p_message_id)
      or (p_mode='message' and latest.content is distinct from p_content) then return jsonb_build_object('status','nothing_to_retry'); end if;
    msg:=latest;
  else
    if p_reply_to_message_id is not null then
      if p_reply_to_message_id=p_message_id or not mared_private.safe_message_quote(p_content,'neutral','[]'::jsonb) then
        return jsonb_build_object('status','invalid');
      end if;
      select mared_private.message_quote_preview(m.content) into preview from public.messages m
        where m.id=p_reply_to_message_id and m.user_id=uid and mared_private.safe_message_quote(m.content,m.mood_tag,m.attachments) for share;
      if preview is null then return jsonb_build_object('status','invalid'); end if;
    end if;
    insert into public.messages(id,user_id,role,content,attachments,reply_to_message_id,reply_to_preview,voice_note)
      values(p_message_id,uid,'user',p_content,p_attachments,p_reply_to_message_id,preview,p_voice_note is true)
      on conflict(id) do nothing returning * into msg;
    if msg.id is null then return jsonb_build_object('status','nothing_to_retry'); end if;
  end if;
  -- An owner may delete their selected retry row directly; keep the FK source locked.
  if msg.id is not null then
    select m.* into msg from public.messages m where m.id=msg.id and m.user_id=uid and m.role='user' for key share;
    if msg.id is null then return jsonb_build_object('status','nothing_to_retry'); end if;
  end if;
  insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,now()+interval '75 seconds')
    on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
  if msg.id is not null then
    update mared_private.chat_turns c set text_message_id=msg.id where c.user_id=uid;
  end if;
  return jsonb_build_object('status','ok','message',case when msg.id is not null then to_jsonb(msg)-'user_id' end);
end $$;

create or replace function public.begin_chat_reply(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_reply_to_message_id uuid,
  p_attachments jsonb default '[]'::jsonb) returns jsonb
language sql security definer set search_path='' as $$
  select public.begin_chat_note(p_id,p_mode,p_content,p_message_id,p_reply_to_message_id,false,p_attachments);
$$;

create function public.finish_chat_note(p_id uuid,p_content text,p_mood text,p_reaction text,p_voice_note boolean,p_search_sources jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); source_id uuid; result jsonb; voice_note_allowed boolean:=false;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id) then return null; end if;
  select c.text_message_id into source_id from mared_private.chat_turns c where c.user_id=uid and c.turn_id=p_id and c.expires_at>now();
  if not found then return null; end if;
  if not mared_private.valid_search_sources(p_search_sources) then raise exception 'Invalid search sources' using errcode='22023'; end if;

  -- The app decides warmth and whether to request a note. Independently recheck
  -- the saved preference, obvious ineligible content, and the bounded cooldown.
  if p_voice_note is true and source_id is not null and p_search_sources='[]'::jsonb
    and char_length(btrim(p_content)) between 1 and 240
    and mared_private.safe_message_quote(p_content,p_mood,'[]'::jsonb)
    and p_content !~* '(https?:|www[.]|[<>{}`\r\n]|=>|\[\[VOICE_NOTE\]\]|(^|[[:space:]])([-+*#][[:space:]]|[0-9٠-٩۰-۹]+[.)][[:space:]]))'
    and exists(select 1 from public.messages m where m.id=source_id and m.user_id=uid and m.role='user' and m.mood_tag not like 'voice_%'
      and mared_private.safe_message_quote(m.content,m.mood_tag,m.attachments))
    and (select count(*)=9 and not bool_or(recent.voice_note) from
      (select m.voice_note from public.messages m where m.user_id=uid and m.role='assistant'
        order by m.created_at desc,m.id desc limit 9) recent) then
    select c.surprise_voice_notes into voice_note_allowed from public.companion_settings c where c.user_id=uid for share;
  end if;
  result:=public.finish_chat_reaction(p_id,p_content,p_mood,p_reaction);
  if result is null then return null; end if;
  if voice_note_allowed is true or p_search_sources<>'[]'::jsonb then
    update public.messages m set voice_note=voice_note_allowed is true,search_sources=p_search_sources
      where m.id=(result->>'id')::uuid and m.user_id=uid and m.role='assistant';
    return result||jsonb_build_object('voice_note',voice_note_allowed is true,'search_sources',p_search_sources);
  end if;
  return result;
end $$;

create function public.save_companion(p_nickname text,p_name text,p_gender text,p_avatar text,p_aura text,p_user_gender text,
  p_personality_tuner jsonb,p_reduced_motion boolean,p_voice_preset text,p_surprise_voice_notes boolean)
returns void language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_surprise_voice_notes is null then raise exception 'Invalid surprise voice notes preference' using errcode='22023'; end if;
  perform public.save_companion(p_nickname,p_name,p_gender,p_avatar,p_aura,p_user_gender,p_personality_tuner,p_reduced_motion,p_voice_preset);
  update public.companion_settings set surprise_voice_notes=p_surprise_voice_notes where user_id=uid;
end $$;

revoke all on function mared_private.valid_search_sources(jsonb) from public,anon,authenticated,service_role;
-- Authenticated legacy INSERT/UPDATE still run the check constraint; column-level
-- grants from migration 016 do not allow setting either new message column.
grant execute on function mared_private.valid_search_sources(jsonb) to authenticated;
revoke all on function public.begin_chat_note(uuid,text,text,uuid,uuid,boolean,jsonb),public.finish_chat_note(uuid,text,text,text,boolean,jsonb),
  public.save_companion(text,text,text,text,text,text,jsonb,boolean,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.begin_chat_note(uuid,text,text,uuid,uuid,boolean,jsonb),public.finish_chat_note(uuid,text,text,text,boolean,jsonb),
  public.save_companion(text,text,text,text,text,text,jsonb,boolean,text,boolean) to authenticated;

create or replace function public.list_messages(
  p_before_at timestamptz default null,p_before_id uuid default null,p_limit int default 35
) returns jsonb
language plpgsql stable security invoker set search_path='' set timezone='UTC' as $$
declare caller uuid:=auth.uid(); page_size int:=greatest(1,least(coalesce(p_limit,35),100)); page_messages jsonb; has_more boolean;
begin
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'Both cursor fields are required' using errcode='22023';
  end if;
  with candidates as (
    (select m.id,m.role,m.content,m.mood_tag,m.created_at,m.attachments,m.user_reaction,m.companion_reaction,m.reply_to_message_id,m.reply_to_preview,m.voice_note,m.search_sources
     from public.messages m where p_before_at is null and m.user_id=caller
     order by m.created_at desc,m.id desc limit page_size+1)
    union all
    (select m.id,m.role,m.content,m.mood_tag,m.created_at,m.attachments,m.user_reaction,m.companion_reaction,m.reply_to_message_id,m.reply_to_preview,m.voice_note,m.search_sources
     from public.messages m where p_before_at is not null and m.user_id=caller and (m.created_at,m.id)<(p_before_at,p_before_id)
     order by m.created_at desc,m.id desc limit page_size+1)
  ), ranked as (
    select c,row_number() over (order by c.created_at desc,c.id desc) as rn from candidates c
  )
  select coalesce(jsonb_agg(to_jsonb(r.c) order by r.rn desc) filter (where r.rn<=page_size),'[]'::jsonb),count(*)>page_size
    into page_messages,has_more from ranked r;
  return jsonb_build_object('messages',page_messages,'nextCursor',case when has_more then
    jsonb_build_object('created_at',page_messages->0->'created_at','id',page_messages->0->'id') end);
end $$;

-- Export already includes full owner rows. Optional fields default for older backups.
create or replace function public.soul_import(p_data jsonb,p_pin text default null) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); verdict text; prop text; i public.identity_profile; c public.companion_settings; settings jsonb;
begin
  verdict:=mared_private.soul_pin(uid,p_pin);
  if verdict is distinct from 'ok' then return verdict; end if;
  if p_data is null or jsonb_typeof(p_data) is distinct from 'object' or pg_column_size(p_data)>37748736 then return 'invalid'; end if;
  foreach prop in array array['profilePrefs','companion_settings','identity_profile'] loop
    if jsonb_typeof(p_data->prop) is distinct from 'object' then return 'invalid'; end if;
  end loop;
  foreach prop in array array['messages','open_loops','blind_spots','secrets_vault'] loop
    if jsonb_typeof(p_data->prop) is distinct from 'array' then return 'invalid'; end if;
    if jsonb_array_length(p_data->prop)>200000 then return 'invalid'; end if;
  end loop;
  if jsonb_typeof(p_data->'identity_profile'->'preferences') is distinct from 'array' then return 'invalid'; end if;
  if jsonb_array_length(p_data->'identity_profile'->'preferences')>100 then return 'invalid'; end if;
  settings:=p_data->'companion_settings';
  if (settings ? 'personality_tuner' and not mared_private.valid_personality_tuner(settings->'personality_tuner'))
    or (settings ? 'reduced_motion' and jsonb_typeof(settings->'reduced_motion') is distinct from 'boolean')
    or (settings ? 'voice_preset' and (jsonb_typeof(settings->'voice_preset') not in ('string','null')
      or not mared_private.valid_voice_preset(settings->>'companion_gender',settings->>'voice_preset')))
    or (settings ? 'surprise_voice_notes' and jsonb_typeof(settings->'surprise_voice_notes') is distinct from 'boolean') then return 'invalid'; end if;
  if exists(select 1 from jsonb_array_elements(p_data->'messages') m where
    (m ? 'voice_note' and jsonb_typeof(m->'voice_note') is distinct from 'boolean')
    or (m ? 'search_sources' and (not mared_private.valid_search_sources(m->'search_sources')
      or (m->'search_sources'<>'[]'::jsonb and (m->>'role' is distinct from 'assistant' or m->'voice_note'='true'::jsonb))))) then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.chat_turns t where t.user_id=uid and t.expires_at>clock_timestamp()) then return 'busy'; end if;
  select * into i from jsonb_populate_record(null::public.identity_profile,p_data->'identity_profile');
  select * into c from jsonb_populate_record(null::public.companion_settings,settings);
  perform public.wipe_user_memory();
  update public.user_profiles set nickname=p_data->'profilePrefs'->>'nickname',
    user_gender=p_data->'profilePrefs'->>'user_gender',preferred_language=p_data->'profilePrefs'->>'preferred_language',
    preferred_theme=p_data->'profilePrefs'->>'preferred_theme' where user_id=uid;
  delete from public.companion_settings where user_id=uid;
  insert into public.companion_settings(user_id,companion_name,companion_gender,avatar_preset,aura_color,updated_at,personality_tuner,reduced_motion,voice_preset,surprise_voice_notes)
    values(uid,c.companion_name,c.companion_gender,c.avatar_preset,c.aura_color,c.updated_at,
      coalesce(c.personality_tuner,'{"mood":45,"honesty":65,"replyLength":45}'::jsonb),coalesce(c.reduced_motion,false),c.voice_preset,coalesce(c.surprise_voice_notes,true));
  delete from public.identity_profile where user_id=uid;
  insert into public.identity_profile(user_id,bio_summary,vibe_style,life_pace,core_traits,updated_at)
    values(uid,i.bio_summary,i.vibe_style,i.life_pace,i.core_traits,i.updated_at);
  insert into mared_private.memory_state(user_id,preferences) values(uid,array(select jsonb_array_elements_text(p_data->'identity_profile'->'preferences')))
    on conflict(user_id) do update set revision=gen_random_uuid(),preferences=excluded.preferences;
  insert into public.open_loops(id,user_id,topic,context,status,follow_up_at,created_at,updated_at)
    select case when exists(select 1 from public.open_loops d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.topic,t.context,t.status,t.follow_up_at,t.created_at,t.updated_at
    from jsonb_populate_recordset(null::public.open_loops,p_data->'open_loops') t;
  insert into public.blind_spots(id,user_id,area,priority,resolved,created_at)
    select case when exists(select 1 from public.blind_spots d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.area,t.priority,t.resolved,t.created_at
    from jsonb_populate_recordset(null::public.blind_spots,p_data->'blind_spots') t;
  insert into public.secrets_vault(id,user_id,title,content,tags,created_at)
    select case when exists(select 1 from public.secrets_vault d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.title,t.content,t.tags,t.created_at
    from jsonb_populate_recordset(null::public.secrets_vault,p_data->'secrets_vault') t;
  -- Resolve quote references inside the supplied backup only, remapping collisions.
  with mapped as materialized (
    select t.*,case when d.id is null then t.id else gen_random_uuid() end as restored_id
    from jsonb_populate_recordset(null::public.messages,p_data->'messages') t
    left join public.messages d on d.id=t.id
  ), links as (
    select t.*,r.restored_id as quote_id,
      case when t.role='user' and (r.restored_id is not null or t.reply_to_message_id is null)
        and mared_private.safe_message_quote(t.reply_to_preview,'neutral','[]'::jsonb)
        then mared_private.message_quote_preview(t.reply_to_preview) end as preview
    from mapped t left join mapped r on r.id=t.reply_to_message_id and r.id<>t.id
      and mared_private.safe_message_quote(r.content,r.mood_tag,coalesce(r.attachments,'[]'::jsonb))
  )
  insert into public.messages(id,user_id,role,content,mood_tag,created_at,attachments,user_reaction,companion_reaction,reply_to_message_id,reply_to_preview,voice_note,search_sources)
    select restored_id,uid,role,content,mood_tag,created_at,coalesce(attachments,'[]'::jsonb),user_reaction,companion_reaction,
      case when preview is not null then quote_id end,preview,coalesce(voice_note,false),coalesce(search_sources,'[]'::jsonb) from links;
  return 'ok';
end $$;

notify pgrst, 'reload schema';
commit;
