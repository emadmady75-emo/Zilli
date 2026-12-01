begin;

-- A caller may group its own spoken turns with a call UUID, but only these RPCs bind
-- the persisted user/assistant pair to that call. Neither direct messages nor old
-- backups can manufacture a source binding. No audio or extra transcript is stored.
create table mared_private.voice_calls (
  user_id uuid not null references auth.users(id) on delete cascade,
  call_id uuid not null,
  generation uuid not null default gen_random_uuid(),
  closed boolean not null default false,
  finalized_capture uuid,
  summary_message_id uuid unique references public.messages(id) on delete set null,
  primary key(user_id,call_id)
);
create table mared_private.voice_call_exchanges (
  user_id uuid not null,
  call_id uuid not null,
  user_message_id uuid primary key references public.messages(id) on delete cascade,
  assistant_message_id uuid unique references public.messages(id) on delete cascade,
  turn_id uuid,
  user_digest bytea not null,
  assistant_digest bytea,
  foreign key (user_id,call_id) references mared_private.voice_calls(user_id,call_id) on delete cascade,
  unique(user_id,turn_id)
);
create index voice_exchanges_call on mared_private.voice_call_exchanges(user_id,call_id);
alter table mared_private.voice_calls enable row level security;
alter table mared_private.voice_call_exchanges enable row level security;
revoke all on mared_private.voice_calls,mared_private.voice_call_exchanges from public,anon,authenticated,service_role;

-- Preserve normal message editing/deletion. New special cards are server-authored;
-- owner-authorized portable restore can still round-trip existing cards.
create policy voice_summary_insert on public.messages as restrictive for insert to authenticated
  with check (mood_tag<>'call_summary');
create policy voice_summary_update on public.messages as restrictive for update to authenticated
  using (mood_tag<>'call_summary') with check (mood_tag<>'call_summary');

create function public.begin_voice_chat(p_id uuid,p_content text,p_call_id uuid,p_message_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); binding mared_private.voice_call_exchanges;
  spoken public.messages; reply public.messages;
begin
  if uid is null or not exists(select 1 from public.user_profiles p where p.user_id=uid and p.onboarding_completed) then
    return jsonb_build_object('status','unauthorized');
  end if;
  if p_id is null or p_call_id is null or p_message_id is null or p_content is null
    or char_length(btrim(p_content)) not between 1 and 4000 then return jsonb_build_object('status','invalid'); end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  select e.* into binding from mared_private.voice_call_exchanges e where e.user_id=uid and e.user_message_id=p_message_id;
  if found then
    select m.* into spoken from public.messages m where m.id=p_message_id and m.user_id=uid and m.role='user' and m.attachments='[]'::jsonb for share;
    if spoken.id is null or spoken.content is distinct from p_content or binding.call_id<>p_call_id
      or binding.user_digest is distinct from sha256(convert_to(spoken.content,'UTF8')) then
      return jsonb_build_object('status','nothing_to_retry');
    end if;
    if binding.assistant_message_id is not null then
      select m.* into reply from public.messages m where m.id=binding.assistant_message_id and m.user_id=uid and m.role='assistant' for share;
      if reply.id is null or binding.assistant_digest is distinct from sha256(convert_to(reply.content,'UTF8')) then
        return jsonb_build_object('status','nothing_to_retry');
      end if;
      return jsonb_build_object('status','completed','message',to_jsonb(spoken)-'user_id','reply',to_jsonb(reply)-'user_id');
    end if;
  end if;
  if exists(select 1 from mared_private.voice_calls c where c.user_id=uid and c.call_id=p_call_id and c.closed) then
    return jsonb_build_object('status','nothing_to_retry');
  end if;
  if exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.expires_at>clock_timestamp()) then
    return jsonb_build_object('status','busy');
  end if;
  if binding.user_message_id is not null then
    insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,clock_timestamp()+interval '75 seconds')
      on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
    update mared_private.voice_call_exchanges e set turn_id=p_id where e.user_id=uid and e.user_message_id=p_message_id;
    return jsonb_build_object('status','ok','message',to_jsonb(spoken)-'user_id');
  end if;
  -- Never adopt an already-existing normal/other-owner message as a voice message.
  -- Insert first with ON CONFLICT; the same owner lock protects other chat RPCs.
  insert into public.messages(id,user_id,role,content,mood_tag) values(p_message_id,uid,'user',p_content,'voice_call')
    on conflict(id) do nothing returning * into spoken;
  if spoken.id is null then return jsonb_build_object('status','nothing_to_retry'); end if;
  insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,clock_timestamp()+interval '75 seconds')
    on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
  insert into mared_private.voice_calls(user_id,call_id) values(uid,p_call_id) on conflict do nothing;
  insert into mared_private.voice_call_exchanges(user_id,call_id,user_message_id,turn_id,user_digest)
    values(uid,p_call_id,p_message_id,p_id,sha256(convert_to(p_content,'UTF8')));
  return jsonb_build_object('status','ok','message',to_jsonb(spoken)-'user_id');
end $$;

create function public.finish_voice_chat(p_id uuid,p_content text,p_mood text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); binding mared_private.voice_call_exchanges;
  spoken public.messages; result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  select e.* into binding from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id;
  if not found then return null; end if;
  select m.* into spoken from public.messages m where m.id=binding.user_message_id and m.user_id=uid
    and m.role='user' and m.attachments='[]'::jsonb for share;
  if spoken.id is null or binding.user_digest is distinct from sha256(convert_to(spoken.content,'UTF8'))
    or exists(select 1 from mared_private.voice_calls c where c.user_id=uid and c.call_id=binding.call_id and c.closed) then
    p_content:=null;
  end if;
  result:=public.finish_chat(p_id,p_content,p_mood);
  if result->>'id' is not null then
    update public.messages set mood_tag='voice_'||p_mood where user_id=uid and id=(result->>'id')::uuid;
    result:=jsonb_set(result,'{mood_tag}',to_jsonb('voice_'||p_mood));
  end if;
  update mared_private.voice_call_exchanges e set turn_id=null,assistant_message_id=(result->>'id')::uuid,
    assistant_digest=sha256(convert_to(result->>'content','UTF8')) where e.user_id=uid and e.user_message_id=binding.user_message_id;
  return result;
end $$;

-- Exclude entire exchanges when either side was session-only, not just the placeholder.
-- Share-lock exact sources while taking a capture or finalizing, even if a direct
-- message edit/delete does not take the advisory lock. Use only the last 10 safe pairs.
create function mared_private.voice_transcript(uid uuid, call uuid) returns jsonb
language sql set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'user',t.spoken,'assistant',t.reply) order by t.created_at,t.id),'[]'::jsonb)
  from (
    select u.id,u.created_at,u.content spoken,a.content reply
    from mared_private.voice_call_exchanges e
    join public.messages u on u.id=e.user_message_id and u.user_id=uid and u.role='user'
    join public.messages a on a.id=e.assistant_message_id and a.user_id=uid and a.role='assistant'
    where e.user_id=uid and e.call_id=call and u.attachments='[]'::jsonb and a.attachments='[]'::jsonb
      and e.user_digest=sha256(convert_to(u.content,'UTF8')) and e.assistant_digest=sha256(convert_to(a.content,'UTF8'))
      and btrim(u.content) not in ('[Private vault request]','[Private vault reply]','[طلب خاص بالخزنة]','[رد خاص بالخزنة]',
        '[Live search reply — shown in this session]','[رد بحث مباشر — يظهر في الجلسة الحالية]')
      and btrim(a.content) not in ('[Private vault request]','[Private vault reply]','[طلب خاص بالخزنة]','[رد خاص بالخزنة]',
        '[Live search reply — shown in this session]','[رد بحث مباشر — يظهر في الجلسة الحالية]')
    order by u.created_at desc,u.id desc limit 10 for share of u,a
  ) t
$$;

create function mared_private.voice_capture(epoch uuid,generation uuid,transcript jsonb) returns uuid
language sql immutable strict set search_path='' as $$
  select left(encode(sha256(convert_to(jsonb_build_array(epoch,generation,transcript)::text,'UTF8')),'hex'),32)::uuid
$$;

create function public.prepare_voice_summary(p_call_id uuid) returns jsonb
language plpgsql security definer set search_path='' set timezone='UTC' as $$
declare uid uuid:=mared_private.memory_owner(); c mared_private.voice_calls; summary public.messages;
  transcript jsonb; epoch uuid; lang text; companion text;
begin
  select v.* into c from mared_private.voice_calls v where v.user_id=uid and v.call_id=p_call_id;
  if not found then return jsonb_build_object('status','insufficient'); end if;
  if c.finalized_capture is not null then
    select m.* into summary from public.messages m where m.id=c.summary_message_id and m.user_id=uid and m.mood_tag='call_summary';
    if found then return jsonb_build_object('status','existing','message',to_jsonb(summary)-'user_id'); end if;
    return jsonb_build_object('status','insufficient');
  end if;
  transcript:=mared_private.voice_transcript(uid,p_call_id);
  if jsonb_array_length(transcript)<2 then return jsonb_build_object('status','insufficient'); end if;
  update mared_private.voice_calls v set closed=true where v.user_id=uid and v.call_id=p_call_id and not v.closed;
  insert into mared_private.memory_state(user_id) values(uid) on conflict do nothing;
  select s.revision into strict epoch from mared_private.memory_state s where s.user_id=uid;
  select p.preferred_language into strict lang from public.user_profiles p where p.user_id=uid;
  select s.companion_name into companion from public.companion_settings s where s.user_id=uid;
  return jsonb_build_object('status','ready','capture',mared_private.voice_capture(epoch,c.generation,transcript),
    'language',lang,'companionName',companion,'exchanges',transcript);
end $$;

-- The model may select a source ID, never write the task text. A deliberately
-- conservative allowlist accepts only an explicit user-owned commitment/reminder
-- from the whole canonical turn. No assistant suggestions, questions, lookup-only
-- requests or inferred follow-ups become tasks. Reuse normalized living-memory keys.
create function mared_private.voice_task(evidence text) returns text
language plpgsql immutable set search_path='' as $$
declare line text:=mared_private.memory_clean(evidence); topic text;
begin
  if line ~ '[[:cntrl:]?؟<>@`]' or line ~* $pattern$(\m(?:maybe|perhaps|unless|if|not|never|nothing|example|pretend|weather|news|trivia|password|token|credential|vault|secret)\M|://|(?:^|[[:space:]])(?:لو|يمكن|مش|ممكن|كلمة السر|السر|الخزنة|الطقس|الأخبار)(?:$|[[:space:]]))$pattern$ then return null; end if;
  topic:=regexp_replace(line,$pattern$^(?:i (?:will|need to|have to|must)|i['’]ll|(?:please )?remind me to|(?:أنا )?(?:لازم|محتاج|محتاجة)|(?:فك[ّ]?رني|ذكرني|ذكّرني)(?: إني| اني)?) +$pattern$,'','i');
  if topic=line then return null; end if;
  topic:=btrim(regexp_replace(topic,'[.!…]+$',''));
  if char_length(topic) not between 6 and 120 or topic ~ '[.!…;؛:]' or topic !~ '[[:alpha:]]' then return null; end if;
  return topic;
end $$;

create function public.commit_voice_summary(p_user_id uuid,p_call_id uuid,p_capture uuid,p_card jsonb,p_next_step_ids jsonb) returns jsonb
language plpgsql security definer set search_path='' set timezone='UTC' as $$
declare c mared_private.voice_calls; summary public.messages; transcript jsonb; epoch uuid;
  v jsonb; evidence text; task_topic text;
begin
  if p_user_id is null or p_call_id is null or p_capture is null then return jsonb_build_object('status','invalid'); end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,82));
  select c0.* into c from mared_private.voice_calls c0 where c0.user_id=p_user_id and c0.call_id=p_call_id;
  if not found or not c.closed then return jsonb_build_object('status','stale'); end if;
  if c.finalized_capture is not null then
    select m.* into summary from public.messages m where m.id=c.summary_message_id and m.user_id=p_user_id and m.mood_tag='call_summary';
    if found and c.finalized_capture=p_capture then return jsonb_build_object('status','existing','message',to_jsonb(summary)-'user_id'); end if;
    return jsonb_build_object('status','stale');
  end if;
  select s.revision into epoch from mared_private.memory_state s where s.user_id=p_user_id;
  transcript:=mared_private.voice_transcript(p_user_id,p_call_id);
  if jsonb_array_length(transcript)<2 or p_capture is distinct from mared_private.voice_capture(epoch,c.generation,transcript) then
    return jsonb_build_object('status','stale');
  end if;
  if jsonb_typeof(p_card) is distinct from 'object' or pg_column_size(p_card)>3850
    or not (p_card ?& array['version','title','bullets','durationMs']) or p_card-array['version','title','bullets','durationMs']<>'{}'::jsonb
    or p_card->'version'<>'1'::jsonb or jsonb_typeof(p_card->'title')<>'string' or jsonb_typeof(p_card->'durationMs')<>'number'
    or p_card->>'durationMs' !~ '^[0-9]{1,8}$' or jsonb_typeof(p_card->'bullets')<>'array'
    or jsonb_typeof(p_next_step_ids) is distinct from 'array' or pg_column_size(p_next_step_ids)>512 then
    return jsonb_build_object('status','invalid');
  end if;
  if (p_card->>'durationMs')::integer>86400000 or jsonb_array_length(p_card->'bullets') not between 2 and 4
    or jsonb_array_length(p_next_step_ids)>5 or char_length(p_card->>'title') not between 1 and 96
    or p_card->>'title'<>btrim(p_card->>'title') or p_card->>'title' ~ '[[:cntrl:]<>]' then
    return jsonb_build_object('status','invalid');
  end if;
  for v in select value from jsonb_array_elements(p_card->'bullets') loop
    if jsonb_typeof(v)<>'string' or char_length(v#>>'{}') not between 1 and 240 or v#>>'{}'<>btrim(v#>>'{}') or v#>>'{}' ~ '[[:cntrl:]<>]' then
      return jsonb_build_object('status','invalid');
    end if;
  end loop;
  insert into public.messages(user_id,role,content,mood_tag,created_at)
    values(p_user_id,'assistant',p_card::text,'call_summary',clock_timestamp()) returning * into summary;
  update mared_private.voice_calls v0 set finalized_capture=p_capture,summary_message_id=summary.id
    where v0.user_id=p_user_id and v0.call_id=p_call_id;

  for v in select distinct value from jsonb_array_elements(p_next_step_ids) loop
    select t.item->>'user' into evidence from jsonb_array_elements(transcript) t(item) where t.item->'id'=v;
    task_topic:=mared_private.voice_task(evidence);
    if task_topic is not null and not exists(select 1 from public.open_loops l where l.user_id=p_user_id
      and md5(mared_private.memory_key(l.topic))=md5(mared_private.memory_key(task_topic))
      and mared_private.memory_key(l.topic)=mared_private.memory_key(task_topic)) then
      insert into public.open_loops(user_id,topic) values(p_user_id,task_topic);
    end if;
  end loop;
  return jsonb_build_object('status','saved','message',to_jsonb(summary)-'user_id');
end $$;

-- Keep all existing wipe effects. Portable replacement uses this same function.
create or replace function public.wipe_user_memory() returns void
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.chat_turns where user_id=uid;
  delete from mared_private.voice_calls where user_id=uid;
  delete from mared_private.memory_receipts where user_id=uid;
  delete from public.messages where user_id=uid;
  delete from public.open_loops where user_id=uid;
  delete from public.secrets_vault where user_id=uid;
  delete from public.blind_spots where user_id=uid;
  update public.identity_profile set bio_summary='',vibe_style='friendly_bold',life_pace='balanced',core_traits='{}'::jsonb where user_id=uid;
  update mared_private.memory_state set revision=gen_random_uuid(),preferences='{}' where user_id=uid;
end $$;

revoke all on function mared_private.voice_transcript(uuid,uuid),mared_private.voice_capture(uuid,uuid,jsonb),mared_private.voice_task(text),
  public.begin_voice_chat(uuid,text,uuid,uuid),public.finish_voice_chat(uuid,text,text),public.prepare_voice_summary(uuid),
  public.commit_voice_summary(uuid,uuid,uuid,jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.begin_voice_chat(uuid,text,uuid,uuid),public.finish_voice_chat(uuid,text,text),
  public.prepare_voice_summary(uuid) to authenticated;
grant execute on function public.commit_voice_summary(uuid,uuid,uuid,jsonb,jsonb) to service_role;

commit;
