begin;

create function mared_private.valid_reaction(emoji text) returns boolean
language sql immutable set search_path='' as $$
  select emoji is null or emoji in ('❤️','😂','🌹','🔥','👍','😮','😢');
$$;

alter table public.messages
  add column user_reaction text,
  add column companion_reaction text,
  add column reply_to_message_id uuid,
  add column reply_to_preview text,
  add constraint messages_owner_id unique(user_id,id),
  add constraint messages_quote_owner foreign key(user_id,reply_to_message_id)
    references public.messages(user_id,id) on delete set null (reply_to_message_id),
  add constraint messages_reactions check(mared_private.valid_reaction(user_reaction)
    and mared_private.valid_reaction(companion_reaction) and (companion_reaction is null or role='user')),
  add constraint messages_quote_shape check(
    (reply_to_message_id is null or (reply_to_message_id<>id and reply_to_preview is not null))
    and (reply_to_preview is null or (role='user' and char_length(btrim(reply_to_preview)) between 1 and 160
      and reply_to_preview !~ '[[:cntrl:]]')));
create index messages_quote_reference on public.messages(user_id,reply_to_message_id) where reply_to_message_id is not null;

-- Preserve existing owner-RLS writes, but the new metadata is only written by the scoped RPCs.
revoke insert,update on public.messages from authenticated;
grant insert(id,user_id,role,content,mood_tag,created_at,attachments),
  update(id,user_id,role,content,mood_tag,created_at,attachments) on public.messages to authenticated;

create function mared_private.safe_message_quote(p_content text,p_mood text,p_attachments jsonb) returns boolean
language sql immutable set search_path='' as $$
  select p_attachments='[]'::jsonb and p_mood<>'call_summary' and nullif(btrim(regexp_replace(p_content,'[[:space:]]+',' ','g')),'') is not null
    and btrim(regexp_replace(p_content,'[[:space:]]+',' ','g')) not in (
      '[Private vault request]','[Private vault reply]','[طلب خاص بالخزنة]','[رد خاص بالخزنة]',
      '[Live search reply — shown in this session]','[رد بحث مباشر — يظهر في الجلسة الحالية]')
    -- Older rows or direct/portable imports can contain a raw vault command or reply.
    and p_content !~* $vault$^[[:space:]]*(?:(?:please[ \t]+)?(?:/vault[ \t]+(?:save|recall)|(?:save|store|remember)[ \t]+(?:in|to)[ \t]+(?:my[ \t]+|the[ \t]+)?vault|(?:recall|retrieve|get|show me)[ \t]+from[ \t]+(?:my[ \t]+|the[ \t]+)?vault|save this secret|keep this secret|store this secret|remember my secret|open my vault|I found it in your vault)|(?:(?:لو سمحت|من فضلك)[ \t]+)?(?:(?:[اأإ]حفظ|[اأإ]?خزّ?ن|سجّ?ل)[ \t]+(?:في|جوه|داخل)[ \t]+(?:الخزانة|الخزنة|خزنتي|خزانتي)|(?:هات|جيب|طلع|طلّع|[اأإ]سترجع|فكّ?رني)[ \t]+من[ \t]+(?:الخزانة|الخزنة|خزنتي|خزانتي)|[اأإ]حفظ السر ده|ده سر بينا|خليه في الخزنة|فاكر السر اللي قولتلك عليه|[اإ]فتح الخزنة|لقيتها في الخزنة))($|[[:space:]:：؟])$vault$;
$$;

create function mared_private.message_quote_preview(p_content text) returns text
language sql immutable set search_path='' as $$
  select case when char_length(clean)>160 then left(clean,159)||'…' else nullif(clean,'') end
  from (select btrim(regexp_replace(translate(p_content,U&'\061C\200E\200F\202A\202B\202C\202D\202E\2066\2067\2068\2069',''),
    '[[:space:][:cntrl:]]+',' ','g')) as clean) s;
$$;

-- Bind the exact originating row to the lease, not whichever message is latest at finish.
-- Old begin_chat and begin_voice_chat still use their original signatures and statements.
alter table mared_private.chat_turns add column text_message_id uuid references public.messages(id) on delete set null;
create index chat_text_message_reference on mared_private.chat_turns(text_message_id) where text_message_id is not null;
create function mared_private.clear_text_turn_source() returns trigger
language plpgsql set search_path='' as $$
begin
  new.text_message_id:=null;
  return new;
end $$;
create trigger clear_text_turn_source before update of turn_id,expires_at on mared_private.chat_turns
  for each row execute function mared_private.clear_text_turn_source();

create function public.begin_chat_reply(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_reply_to_message_id uuid,p_attachments jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); latest public.messages%rowtype; msg public.messages%rowtype; preview text;
begin
  if uid is null or not exists(select 1 from public.user_profiles p where p.user_id=uid and p.onboarding_completed) then return jsonb_build_object('status','unauthorized'); end if;
  if p_id is null or p_mode is null or p_mode not in ('first_encounter','message','retry') or not public.valid_message_attachments(p_attachments) then return jsonb_build_object('status','invalid'); end if;
  if p_mode='message' then
    if p_message_id is null or p_content is null or char_length(btrim(p_content))>4000
      or (btrim(p_content)='' and (p_content<>'' or p_attachments='[]'::jsonb))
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
    insert into public.messages(id,user_id,role,content,attachments,reply_to_message_id,reply_to_preview)
      values(p_message_id,uid,'user',p_content,p_attachments,p_reply_to_message_id,preview) on conflict(id) do nothing returning * into msg;
    if msg.id is null then return jsonb_build_object('status','nothing_to_retry'); end if;
  end if;
  -- A row selected for retry can be deleted directly by the owner. Lock the
  -- canonical row before creating the lease binding so the FK cannot race it.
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

create function public.finish_chat_reaction(p_id uuid,p_content text,p_mood text,p_reaction text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); source_id uuid; reacted_id uuid; result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id) then return null; end if;
  select c.text_message_id into source_id from mared_private.chat_turns c where c.user_id=uid and c.turn_id=p_id and c.expires_at>now();
  if not found then return null; end if;
  if not mared_private.valid_reaction(p_reaction) then raise exception 'Invalid reaction' using errcode='22023'; end if;
  if source_id is not null and p_reaction is not null and p_content is not null
      and mared_private.safe_message_quote(p_content,p_mood,'[]'::jsonb) then
    update public.messages m set companion_reaction=p_reaction
      where m.id=source_id and m.user_id=uid and m.role='user' and m.mood_tag not like 'voice_%'
        and mared_private.safe_message_quote(m.content,m.mood_tag,m.attachments) returning m.id into reacted_id;
  end if;
  -- If validation or the assistant insert fails, PostgreSQL rolls the reaction back too.
  result:=public.finish_chat(p_id,p_content,p_mood);
  if result is not null and reacted_id is not null then
    return result||jsonb_build_object('reacted_message_id',reacted_id,'companion_reaction_applied',p_reaction);
  end if;
  return result;
end $$;

create function public.toggle_message_reaction(p_message_id uuid,p_reaction text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); applied text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if not mared_private.valid_reaction(p_reaction) then raise exception 'Invalid reaction' using errcode='22023'; end if;
  update public.messages m set user_reaction=case when m.user_reaction=p_reaction then null else p_reaction end
    where m.id=p_message_id and m.user_id=uid returning m.user_reaction into applied;
  if not found then return null; end if;
  return jsonb_build_object('id',p_message_id,'user_reaction',applied);
end $$;

revoke all on function mared_private.safe_message_quote(text,text,jsonb),mared_private.message_quote_preview(text),
  mared_private.clear_text_turn_source(),mared_private.valid_reaction(text) from public,anon,authenticated,service_role;
grant execute on function mared_private.valid_reaction(text) to authenticated;
revoke all on function public.begin_chat_reply(uuid,text,text,uuid,uuid,jsonb),public.finish_chat_reaction(uuid,text,text,text),
  public.toggle_message_reaction(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.begin_chat_reply(uuid,text,text,uuid,uuid,jsonb),public.finish_chat_reaction(uuid,text,text,text),
  public.toggle_message_reaction(uuid,text) to authenticated;

-- Keep the 012 keyset pagination/projection and the 013 restore semantics.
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
    (select m.id,m.role,m.content,m.mood_tag,m.created_at,m.attachments,m.user_reaction,m.companion_reaction,m.reply_to_message_id,m.reply_to_preview
     from public.messages m where p_before_at is null and m.user_id=caller
     order by m.created_at desc,m.id desc limit page_size+1)
    union all
    (select m.id,m.role,m.content,m.mood_tag,m.created_at,m.attachments,m.user_reaction,m.companion_reaction,m.reply_to_message_id,m.reply_to_preview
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
    or (settings ? 'reduced_motion' and jsonb_typeof(settings->'reduced_motion') is distinct from 'boolean') then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.chat_turns t where t.user_id=uid and t.expires_at>clock_timestamp()) then return 'busy'; end if;
  select * into i from jsonb_populate_record(null::public.identity_profile,p_data->'identity_profile');
  select * into c from jsonb_populate_record(null::public.companion_settings,settings);
  perform public.wipe_user_memory();
  update public.user_profiles set nickname=p_data->'profilePrefs'->>'nickname',
    user_gender=p_data->'profilePrefs'->>'user_gender',preferred_language=p_data->'profilePrefs'->>'preferred_language',
    preferred_theme=p_data->'profilePrefs'->>'preferred_theme' where user_id=uid;
  delete from public.companion_settings where user_id=uid;
  insert into public.companion_settings(user_id,companion_name,companion_gender,avatar_preset,aura_color,updated_at,personality_tuner,reduced_motion)
    values(uid,c.companion_name,c.companion_gender,c.avatar_preset,c.aura_color,c.updated_at,
      coalesce(c.personality_tuner,'{"mood":45,"honesty":65,"replyLength":45}'::jsonb),coalesce(c.reduced_motion,false));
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
  -- Remap both ends inside this backup only. No quote may resolve to a live
  -- message from another owner, even if the supplied UUID exists there.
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
  insert into public.messages(id,user_id,role,content,mood_tag,created_at,attachments,user_reaction,companion_reaction,reply_to_message_id,reply_to_preview)
    select restored_id,uid,role,content,mood_tag,created_at,coalesce(attachments,'[]'::jsonb),user_reaction,companion_reaction,
      case when preview is not null then quote_id end,preview from links;
  return 'ok';
end $$;

notify pgrst, 'reload schema';
commit;