begin;

-- Main Room is the null scope. Existing rows (including in-flight leases) stay there.
create table if not exists public.spaces (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 80),
  goal text check (char_length(goal)<=280),
  icon text not null default 'briefcase' check (icon in ('briefcase','code','lightbulb','rocket','wallet','heart','folder')),
  color text not null default 'indigo' check (color in ('indigo','emerald','amber','rose','sky','violet')),
  is_archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id,id)
);
create table if not exists public.space_tasks (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 400),
  status text not null default 'todo' check (status in ('todo','done')),
  due_date text check (char_length(due_date)<=64),
  source_message_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (user_id,space_id) references public.spaces(user_id,id) on delete cascade,
  foreign key (user_id,source_message_id) references public.messages(user_id,id) on delete set null (source_message_id)
);
alter table public.messages add column if not exists space_id uuid;
alter table mared_private.visual_memories add column if not exists space_id uuid;
alter table mared_private.chat_turns add column if not exists space_id uuid;
do $$begin
  if not exists(select 1 from pg_catalog.pg_constraint where conrelid='public.messages'::regclass and conname='messages_space_owner') then
    alter table public.messages add constraint messages_space_owner
      foreign key(user_id,space_id) references public.spaces(user_id,id) on delete cascade;
  end if;
  if not exists(select 1 from pg_catalog.pg_constraint where conrelid='mared_private.visual_memories'::regclass and conname='visual_space_owner') then
    alter table mared_private.visual_memories add constraint visual_space_owner
      foreign key(user_id,space_id) references public.spaces(user_id,id) on delete set null (space_id);
  end if;
  if not exists(select 1 from pg_catalog.pg_constraint where conrelid='mared_private.chat_turns'::regclass and conname='turn_space_owner') then
    alter table mared_private.chat_turns add constraint turn_space_owner
      foreign key(user_id,space_id) references public.spaces(user_id,id) on delete cascade;
  end if;
end$$;
create index if not exists spaces_owner_active on public.spaces(user_id,updated_at desc,id desc) where not is_archived;
create index if not exists messages_owner_scope_timeline on public.messages(user_id,space_id,created_at desc,id desc);
create index if not exists space_tasks_owner_scope on public.space_tasks(user_id,space_id);
create index if not exists space_tasks_owner_source on public.space_tasks(user_id,source_message_id) where source_message_id is not null;
create index if not exists visual_memories_owner_scope on mared_private.visual_memories(user_id,space_id) where space_id is not null;

alter table public.spaces enable row level security;
alter table public.space_tasks enable row level security;
revoke all on public.spaces,public.space_tasks from public,anon,authenticated,service_role;
grant select,insert on public.spaces to authenticated;
revoke update(is_archived) on public.spaces from authenticated;
grant update(title,goal,icon,color) on public.spaces to authenticated;
grant select,insert,update,delete on public.space_tasks to authenticated;
-- No authenticated DELETE grant or policy: the explicit owner RPC takes the
-- common lock and returns the attachment cleanup receipt after the cascade.
drop policy if exists spaces_select on public.spaces;
create policy spaces_select on public.spaces for select to authenticated using (user_id=(select auth.uid()) and not is_archived);
drop policy if exists spaces_insert on public.spaces;
create policy spaces_insert on public.spaces for insert to authenticated with check (user_id=(select auth.uid()) and not is_archived);
drop policy if exists spaces_update on public.spaces;
create policy spaces_update on public.spaces for update to authenticated
  using (user_id=(select auth.uid()) and not is_archived) with check (user_id=(select auth.uid()));
drop policy if exists space_tasks_scope on public.space_tasks;
create policy space_tasks_scope on public.space_tasks for all to authenticated
  using (user_id=(select auth.uid()) and exists(select 1 from public.spaces s where s.id=space_id and s.user_id=space_tasks.user_id))
  with check (user_id=(select auth.uid()) and exists(select 1 from public.spaces s where s.id=space_id and s.user_id=space_tasks.user_id)
    and (source_message_id is null or exists(select 1 from public.messages m where m.id=source_message_id
      and m.user_id=space_tasks.user_id and m.space_id=space_tasks.space_id)));

-- Authenticated direct message reads include active scopes only. Existing
-- app queries must still pass a scope predicate when gathering conversation context.
drop policy if exists messages_active_scope on public.messages;
create policy messages_active_scope on public.messages as restrictive for all to authenticated
  using (space_id is null or exists(select 1 from public.spaces s where s.id=space_id and s.user_id=messages.user_id))
  with check (space_id is null or exists(select 1 from public.spaces s where s.id=space_id and s.user_id=messages.user_id));
-- Keep legacy direct writes for Main Room only. Workspace writes use the lease
-- and message removal is part of the Space deletion/backup/wipe transaction.
drop policy if exists messages_legacy_insert on public.messages;
create policy messages_legacy_insert on public.messages as restrictive for insert to authenticated with check (space_id is null);
drop policy if exists messages_legacy_update on public.messages;
create policy messages_legacy_update on public.messages as restrictive for update to authenticated
  using (space_id is null) with check (space_id is null);
drop policy if exists messages_legacy_delete on public.messages;
create policy messages_legacy_delete on public.messages as restrictive for delete to authenticated using (space_id is null);

-- Preserve the owner/scope of a persisted message. Quotes cannot cross scopes
-- even during an administrative insert; AFTER allows forward links in a batch.
create or replace function mared_private.guard_message_scope() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and (new.space_id is distinct from old.space_id or new.user_id is distinct from old.user_id) then
    raise exception 'Message owner and scope are immutable' using errcode='23514';
  end if;
  if new.reply_to_message_id is not null and not exists(select 1 from public.messages m
    where m.id=new.reply_to_message_id and m.user_id=new.user_id and m.space_id is not distinct from new.space_id) then
    raise exception 'Quote must reference the same scope' using errcode='23514';
  end if;
  return null;
end $$;
drop trigger if exists guard_message_scope on public.messages;
create trigger guard_message_scope after insert or update of user_id,space_id,reply_to_message_id on public.messages
  for each row execute function mared_private.guard_message_scope();

create or replace function mared_private.guard_task_source_scope() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.source_message_id is not null and not exists(select 1 from public.messages m
    where m.id=new.source_message_id and m.user_id=new.user_id and m.space_id=new.space_id) then
    raise exception 'Task source must reference the same space' using errcode='23514';
  end if;
  return null;
end $$;
drop trigger if exists guard_task_source_scope on public.space_tasks;
create trigger guard_task_source_scope after insert or update of user_id,space_id,source_message_id on public.space_tasks
  for each row execute function mared_private.guard_task_source_scope();

-- Maintain updated_at for direct edits and chat; portable restore uses INSERT.
create or replace function mared_private.touch_space_updated_at() returns trigger
language plpgsql set search_path='' as $$
begin
  new.updated_at:=greatest(old.updated_at,clock_timestamp());
  return new;
end $$;
drop trigger if exists touch_space_updated_at on public.spaces;
create trigger touch_space_updated_at before update on public.spaces for each row execute function mared_private.touch_space_updated_at();
drop trigger if exists touch_space_updated_at on public.space_tasks;
create trigger touch_space_updated_at before update on public.space_tasks for each row execute function mared_private.touch_space_updated_at();

create or replace function public.list_spaces() returns jsonb
language sql stable security invoker set search_path='' set timezone='UTC' as $$
  select coalesce(jsonb_agg(to_jsonb(s)||jsonb_build_object('message_count',
    (select count(*) from public.messages m where m.user_id=s.user_id and m.space_id=s.id))
    order by s.updated_at desc,s.id desc),'[]'::jsonb)
  from public.spaces s where s.user_id=(select auth.uid()) and not s.is_archived;
$$;

-- A restrictive SELECT policy also checks the new row on a direct filtered UPDATE.
-- Keep archived rows invisible; this owner-locked RPC handles the transition.
create or replace function public.archive_space(p_space_id uuid,p_fields jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); archived public.spaces%rowtype;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if jsonb_typeof(p_fields) is distinct from 'object' or pg_column_size(p_fields)>4096 then
    raise exception 'Invalid Space fields' using errcode='22023';
  end if;
  if p_fields-array['title','goal','icon','color']<>'{}'::jsonb or exists(select 1 from jsonb_each(p_fields) f
    where jsonb_typeof(f.value)<>'string' and not (f.key='goal' and f.value='null'::jsonb)) then
    raise exception 'Invalid Space fields' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  update public.spaces s set is_archived=true,
    title=case when p_fields ? 'title' then p_fields->>'title' else s.title end,
    goal=case when p_fields ? 'goal' then p_fields->>'goal' else s.goal end,
    icon=case when p_fields ? 'icon' then p_fields->>'icon' else s.icon end,
    color=case when p_fields ? 'color' then p_fields->>'color' else s.color end
    where s.user_id=uid and s.id=p_space_id and not s.is_archived returning s.* into archived;
  if not found then return null; end if;
  -- Release the owner-wide lease immediately; the old reply cannot be finalized.
  delete from mared_private.chat_turns c where c.user_id=uid and c.space_id=p_space_id;
  return to_jsonb(archived);
end $$;

create or replace function public.delete_space(p_space_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); candidates jsonb; orphaned jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  perform 1 from public.spaces s where s.user_id=uid and s.id=p_space_id for update;
  if not found then return null; end if;
  -- Freeze direct owner edits/deletes of the attachment metadata before collecting it.
  perform 1 from public.messages m where m.user_id=uid and m.space_id=p_space_id for update;
  select coalesce(jsonb_agg(d.item),'[]'::jsonb) into candidates from (
    select distinct on (a.item->>'storagePath') a.item
    from public.messages m cross join lateral jsonb_array_elements(m.attachments) a(item)
    where m.user_id=uid and m.space_id=p_space_id and split_part(a.item->>'storagePath','/',1)=uid::text
      and public.valid_message_attachments(jsonb_build_array(a.item))
    order by a.item->>'storagePath',m.id
  ) d;
  delete from public.spaces s where s.user_id=uid and s.id=p_space_id;
  -- Check all surviving owner references, including archived Spaces. Actual
  -- Storage removal is separate and must run only after this transaction commits.
  select coalesce(jsonb_agg(a.item order by a.item->>'storagePath'),'[]'::jsonb) into orphaned
  from jsonb_array_elements(candidates) a(item)
  where not exists(select 1 from public.messages m where m.user_id=uid and m.attachments<>'[]'::jsonb
    and m.attachments @> jsonb_build_array(jsonb_build_object('storagePath',a.item->>'storagePath')));
  return jsonb_build_object('attachments',orphaned);
end $$;

-- A legacy or voice upsert must never inherit an expired scoped lease.
create or replace function mared_private.clear_text_turn_source() returns trigger
language plpgsql set search_path='' as $$
begin
  new.text_message_id:=null;
  new.space_id:=null;
  return new;
end $$;

create or replace function public.begin_scoped_chat(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_reply_to_message_id uuid,
  p_voice_note boolean,p_attachments jsonb default '[]'::jsonb,p_space_id uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); latest public.messages%rowtype; msg public.messages%rowtype; preview text;
begin
  if uid is null or not exists(select 1 from public.user_profiles p where p.user_id=uid and p.onboarding_completed) then return jsonb_build_object('status','unauthorized'); end if;
  if p_id is null or p_mode is null or p_mode not in ('first_encounter','message','retry')
    or not public.valid_message_attachments(p_attachments) then return jsonb_build_object('status','invalid'); end if;
  if p_mode='message' then
    if p_message_id is null or p_content is null or char_length(btrim(p_content))>4000
      or (btrim(p_content)='' and (p_content<>'' or p_attachments='[]'::jsonb))
      or (p_voice_note is true and (btrim(p_content)='' or p_attachments<>'[]'::jsonb))
      or exists(select 1 from jsonb_array_elements(p_attachments) item where split_part(item->>'storagePath','/',1)<>uid::text) then return jsonb_build_object('status','invalid'); end if;
  elsif p_attachments<>'[]'::jsonb or p_reply_to_message_id is not null then
    return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if p_space_id is not null then
    perform 1 from public.spaces s where s.user_id=uid and s.id=p_space_id and not s.is_archived for share;
    if not found then return jsonb_build_object('status','space_unavailable'); end if;
  end if;
  if exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.expires_at>clock_timestamp()) then return jsonb_build_object('status','busy'); end if;
  if exists(select 1 from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id) then return jsonb_build_object('status','invalid'); end if;
  select m.* into latest from public.messages m where m.user_id=uid
    and ((p_space_id is null and m.space_id is null) or m.space_id=p_space_id)
    order by m.created_at desc,m.id desc limit 1;
  if p_mode='first_encounter' then
    if latest.id is not null then return jsonb_build_object('status','not_empty'); end if;
  elsif p_mode='retry' or latest.id=p_message_id then
    if latest.role is distinct from 'user' or (p_message_id is not null and latest.id<>p_message_id)
      or (p_mode='message' and latest.content is distinct from p_content) then return jsonb_build_object('status','nothing_to_retry'); end if;
    if p_reply_to_message_id is not null and p_reply_to_message_id is distinct from latest.reply_to_message_id then
      return jsonb_build_object('status','invalid');
    end if;
    msg:=latest;
  else
    if p_reply_to_message_id is not null then
      if p_reply_to_message_id=p_message_id or not mared_private.safe_message_quote(p_content,'neutral','[]'::jsonb) then
        return jsonb_build_object('status','invalid');
      end if;
      select mared_private.message_quote_preview(m.content) into preview from public.messages m
        where m.id=p_reply_to_message_id and m.user_id=uid and m.space_id is not distinct from p_space_id
          and mared_private.safe_message_quote(m.content,m.mood_tag,m.attachments) for share;
      if preview is null then return jsonb_build_object('status','invalid'); end if;
    end if;
    insert into public.messages(id,user_id,space_id,role,content,attachments,reply_to_message_id,reply_to_preview,voice_note)
      values(p_message_id,uid,p_space_id,'user',p_content,p_attachments,p_reply_to_message_id,preview,p_voice_note is true)
      on conflict(id) do nothing returning * into msg;
    if msg.id is null then return jsonb_build_object('status','nothing_to_retry'); end if;
    if p_space_id is not null then update public.spaces s set updated_at=clock_timestamp() where s.id=p_space_id and s.user_id=uid; end if;
  end if;
  if msg.id is not null then
    select m.* into msg from public.messages m where m.id=msg.id and m.user_id=uid and m.role='user'
      and m.space_id is not distinct from p_space_id for share;
    if msg.id is null then return jsonb_build_object('status','nothing_to_retry'); end if;
  end if;
  insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,clock_timestamp()+interval '75 seconds')
    on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
  update mared_private.chat_turns c set text_message_id=msg.id,space_id=p_space_id where c.user_id=uid;
  return jsonb_build_object('status','ok','message',case when msg.id is not null then to_jsonb(msg)-'user_id' end);
end $$;

-- Existing overloads remain Main Room entry points; finish derives scope only
-- from the persisted lease, never from an optional or caller-authored parameter.
create or replace function public.begin_chat_note(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_reply_to_message_id uuid,
  p_voice_note boolean,p_attachments jsonb default '[]'::jsonb) returns jsonb
language sql security definer set search_path='' as $$
  select public.begin_scoped_chat(p_id,p_mode,p_content,p_message_id,p_reply_to_message_id,p_voice_note,p_attachments,null);
$$;
create or replace function public.begin_chat(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_attachments jsonb default '[]'::jsonb) returns jsonb
language sql security definer set search_path='' as $$
  select public.begin_scoped_chat(p_id,p_mode,p_content,p_message_id,null,false,p_attachments,null);
$$;
create or replace function public.begin_chat(p_id uuid,p_mode text,p_content text) returns jsonb
language sql security definer set search_path='' as $$
  select public.begin_scoped_chat(p_id,p_mode,p_content,case when p_mode='message' then gen_random_uuid() end,null,false,'[]'::jsonb,null);
$$;

create or replace function public.finish_chat(p_id uuid,p_content text,p_mood text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); msg public.messages%rowtype; lease mared_private.chat_turns%rowtype;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.chat_turns c where c.user_id=uid and c.turn_id=p_id and c.expires_at>clock_timestamp() returning c.* into lease;
  if not found or p_content is null then return null; end if;
  if lease.space_id is not null then
    perform 1 from public.spaces s where s.user_id=uid and s.id=lease.space_id and not s.is_archived for share;
    if not found then return null; end if;
  end if;
  if p_mood is null or p_mood not in ('anchor','copilot','nudge','playful') or char_length(btrim(p_content)) not between 1 and 4000 then
    raise exception 'Invalid reply' using errcode='22023';
  end if;
  insert into public.messages(user_id,space_id,role,content,mood_tag)
    values(uid,lease.space_id,'assistant',p_content,p_mood) returning * into msg;
  if lease.space_id is not null then update public.spaces s set updated_at=clock_timestamp() where s.id=lease.space_id and s.user_id=uid; end if;
  return to_jsonb(msg)-'user_id';
end $$;

create or replace function public.list_scoped_messages(
  p_before_at timestamptz default null,p_before_id uuid default null,p_limit int default 35,p_space_id uuid default null
) returns jsonb
language plpgsql stable security invoker set search_path='' set timezone='UTC' as $$
declare caller uuid:=auth.uid(); page_size int:=greatest(1,least(coalesce(p_limit,35),100)); page_messages jsonb; has_more boolean;
begin
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'Both cursor fields are required' using errcode='22023';
  end if;
  if p_space_id is not null and not exists(select 1 from public.spaces s where s.id=p_space_id and s.user_id=caller and not s.is_archived) then
    raise exception 'Space unavailable' using errcode='P0002';
  end if;
  with candidates as (
    (select m.id,m.role,m.content,m.mood_tag,m.created_at,m.attachments,m.user_reaction,m.companion_reaction,m.reply_to_message_id,m.reply_to_preview,m.voice_note,m.search_sources,m.space_id
     from public.messages m where p_before_at is null and m.user_id=caller
       and ((p_space_id is null and m.space_id is null) or m.space_id=p_space_id)
     order by m.created_at desc,m.id desc limit page_size+1)
    union all
    (select m.id,m.role,m.content,m.mood_tag,m.created_at,m.attachments,m.user_reaction,m.companion_reaction,m.reply_to_message_id,m.reply_to_preview,m.voice_note,m.search_sources,m.space_id
     from public.messages m where p_before_at is not null and m.user_id=caller and (m.created_at,m.id)<(p_before_at,p_before_id)
       and ((p_space_id is null and m.space_id is null) or m.space_id=p_space_id)
     order by m.created_at desc,m.id desc limit page_size+1)
  ), ranked as (
    select c,row_number() over (order by c.created_at desc,c.id desc) as rn from candidates c
  )
  select coalesce(jsonb_agg(to_jsonb(r.c) order by r.rn desc) filter (where r.rn<=page_size),'[]'::jsonb),count(*)>page_size
    into page_messages,has_more from ranked r;
  return jsonb_build_object('messages',page_messages,'nextCursor',case when has_more then
    jsonb_build_object('created_at',page_messages->0->'created_at','id',page_messages->0->'id') end);
end $$;

create or replace function public.list_messages(p_before_at timestamptz default null,p_before_id uuid default null,p_limit int default 35) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_set(page,'{messages}',(select coalesce(jsonb_agg(item-'space_id' order by pos),'[]'::jsonb)
    from jsonb_array_elements(page->'messages') with ordinality m(item,pos)))
  from public.list_scoped_messages(p_before_at,p_before_id,p_limit,null) as p(page);
$$;

revoke all on function mared_private.guard_message_scope(),mared_private.guard_task_source_scope(),mared_private.touch_space_updated_at()
  from public,anon,authenticated,service_role;
revoke all on function public.list_spaces(),public.archive_space(uuid,jsonb),public.delete_space(uuid),public.list_scoped_messages(timestamptz,uuid,int,uuid),
  public.begin_scoped_chat(uuid,text,text,uuid,uuid,boolean,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.list_spaces(),public.archive_space(uuid,jsonb),public.delete_space(uuid),public.list_scoped_messages(timestamptz,uuid,int,uuid),
  public.begin_scoped_chat(uuid,text,text,uuid,uuid,boolean,jsonb,uuid) to authenticated;

-- Finish metadata shares the lease scope and transaction.
create or replace function public.finish_chat_reaction(p_id uuid,p_content text,p_mood text,p_reaction text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); source_id uuid; scope_id uuid; reacted_id uuid; result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id) then return null; end if;
  select c.text_message_id,c.space_id into source_id,scope_id from mared_private.chat_turns c where c.user_id=uid and c.turn_id=p_id and c.expires_at>clock_timestamp();
  if not found then return null; end if;
  if not mared_private.valid_reaction(p_reaction) then raise exception 'Invalid reaction' using errcode='22023'; end if;
  result:=public.finish_chat(p_id,p_content,p_mood);
  if result is null then return null; end if;
  if source_id is not null and p_reaction is not null and p_content is not null
      and mared_private.safe_message_quote(p_content,p_mood,'[]'::jsonb) then
    update public.messages m set companion_reaction=p_reaction
      where m.id=source_id and m.user_id=uid and m.space_id is not distinct from scope_id and m.role='user' and m.mood_tag not like 'voice_%'
        and mared_private.safe_message_quote(m.content,m.mood_tag,m.attachments) returning m.id into reacted_id;
  end if;
  if reacted_id is not null then
    return result||jsonb_build_object('reacted_message_id',reacted_id,'companion_reaction_applied',p_reaction);
  end if;
  return result;
end $$;

create or replace function public.finish_chat_note(p_id uuid,p_content text,p_mood text,p_reaction text,p_voice_note boolean,p_search_sources jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); source_id uuid; scope_id uuid; result jsonb; voice_note_allowed boolean:=false;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id) then return null; end if;
  select c.text_message_id,c.space_id into source_id,scope_id from mared_private.chat_turns c where c.user_id=uid and c.turn_id=p_id and c.expires_at>clock_timestamp();
  if not found then return null; end if;
  if not mared_private.valid_search_sources(p_search_sources) then raise exception 'Invalid search sources' using errcode='22023'; end if;

  -- The app decides warmth and whether to request a note. Independently recheck
  -- the saved preference, obvious ineligible content, and the bounded cooldown.
  if p_voice_note is true and source_id is not null and p_search_sources='[]'::jsonb
    and char_length(btrim(p_content)) between 1 and 240
    and mared_private.safe_message_quote(p_content,p_mood,'[]'::jsonb)
    and p_content !~* '(https?:|www[.]|[<>{}`\r\n]|=>|\[\[VOICE_NOTE\]\]|(^|[[:space:]])([-+*#][[:space:]]|[0-9٠-٩۰-۹]+[.)][[:space:]]))'
    and exists(select 1 from public.messages m where m.id=source_id and m.user_id=uid and m.space_id is not distinct from scope_id and m.role='user' and m.mood_tag not like 'voice_%'
      and mared_private.safe_message_quote(m.content,m.mood_tag,m.attachments))
    and (select count(*)=9 and not bool_or(recent.voice_note) from
      (select m.voice_note from public.messages m where m.user_id=uid and m.space_id is not distinct from scope_id and m.role='assistant'
        order by m.created_at desc,m.id desc limit 9) recent) then
    select c.surprise_voice_notes into voice_note_allowed from public.companion_settings c where c.user_id=uid for share;
  end if;
  result:=public.finish_chat_reaction(p_id,p_content,p_mood,p_reaction);
  if result is null then return null; end if;
  if voice_note_allowed is true or p_search_sources<>'[]'::jsonb then
    update public.messages m set voice_note=voice_note_allowed is true,search_sources=p_search_sources
      where m.id=(result->>'id')::uuid and m.user_id=uid and m.space_id is not distinct from scope_id and m.role='assistant';
    return result||jsonb_build_object('voice_note',voice_note_allowed is true,'search_sources',p_search_sources);
  end if;
  return result;
end $$;

create or replace function public.toggle_message_reaction(p_message_id uuid,p_reaction text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); applied text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if not mared_private.valid_reaction(p_reaction) then raise exception 'Invalid reaction' using errcode='22023'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  update public.messages m set user_reaction=case when m.user_reaction=p_reaction then null else p_reaction end
    where m.id=p_message_id and m.user_id=uid and (m.space_id is null or exists(select 1 from public.spaces s
      where s.id=m.space_id and s.user_id=uid and not s.is_archived)) returning m.user_reaction into applied;
  if not found then return null; end if;
  return jsonb_build_object('id',p_message_id,'user_reaction',applied);
end $$;

-- Classic/live voice exchanges and Pulse are always Main Room operations.
create or replace function public.begin_voice_chat(p_id uuid,p_content text,p_call_id uuid,p_message_id uuid) returns jsonb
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
    select m.* into spoken from public.messages m where m.id=p_message_id and m.user_id=uid and m.space_id is null and m.role='user' and m.attachments='[]'::jsonb for share;
    if spoken.id is null or spoken.content is distinct from p_content or binding.call_id<>p_call_id
      or binding.user_digest is distinct from sha256(convert_to(spoken.content,'UTF8')) then
      return jsonb_build_object('status','nothing_to_retry');
    end if;
    if binding.assistant_message_id is not null then
      select m.* into reply from public.messages m where m.id=binding.assistant_message_id and m.user_id=uid and m.space_id is null and m.role='assistant' for share;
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

create or replace function public.finish_voice_chat(p_id uuid,p_content text,p_mood text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); binding mared_private.voice_call_exchanges;
  spoken public.messages; result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  select e.* into binding from mared_private.voice_call_exchanges e where e.user_id=uid and e.turn_id=p_id;
  if not found or not exists(select 1 from mared_private.chat_turns c
    where c.user_id=uid and c.turn_id=p_id and c.space_id is null and c.expires_at>clock_timestamp()) then return null; end if;
  select m.* into spoken from public.messages m where m.id=binding.user_message_id and m.user_id=uid
    and m.space_id is null and m.role='user' and m.attachments='[]'::jsonb for share;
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

create or replace function mared_private.voice_transcript(uid uuid, call uuid) returns jsonb
language sql set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'user',t.spoken,'assistant',t.reply) order by t.created_at,t.id),'[]'::jsonb)
  from (
    select u.id,u.created_at,u.content spoken,a.content reply
    from mared_private.voice_call_exchanges e
    join public.messages u on u.id=e.user_message_id and u.user_id=uid and u.space_id is null and u.role='user'
    join public.messages a on a.id=e.assistant_message_id and a.user_id=uid and a.space_id is null and a.role='assistant'
    where e.user_id=uid and e.call_id=call and u.attachments='[]'::jsonb and a.attachments='[]'::jsonb
      and e.user_digest=sha256(convert_to(u.content,'UTF8')) and e.assistant_digest=sha256(convert_to(a.content,'UTF8'))
      and btrim(u.content) not in ('[Private vault request]','[Private vault reply]','[طلب خاص بالخزنة]','[رد خاص بالخزنة]',
        '[Live search reply — shown in this session]','[رد بحث مباشر — يظهر في الجلسة الحالية]')
      and btrim(a.content) not in ('[Private vault request]','[Private vault reply]','[طلب خاص بالخزنة]','[رد خاص بالخزنة]',
        '[Live search reply — shown in this session]','[رد بحث مباشر — يظهر في الجلسة الحالية]')
    order by u.created_at desc,u.id desc limit 10 for share of u,a
  ) t
$$;

create or replace function mared_private.pulse_idle(uid uuid, at_time timestamptz) returns boolean
language sql stable set search_path='' as $$
  select coalesce((select m.created_at <= at_time - interval '48 hours'
    from public.messages m where m.user_id=uid and m.space_id is null and m.role='user'
    order by m.created_at desc limit 1),false)
    and not exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.expires_at>at_time);
$$;

create or replace function mared_private.record_pulse(uid uuid, is_manual boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  profile public.user_profiles%rowtype;
  msg public.messages%rowtype;
  pace text;
  topic text;
  due timestamptz;
  kind text;
  line text;
  previous uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  select * into profile from public.user_profiles p where p.user_id=uid and p.onboarding_completed;
  if not found then return null; end if;
  if exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.expires_at>clock_timestamp()) then return null; end if;
  if is_manual then
    select l.message_id,l.hook_type into previous,kind from public.pulse_logs l
    where l.user_id=uid and l.is_test and l.sent_at>clock_timestamp()-interval '20 seconds' order by l.sent_at desc limit 1;
    if found then
      select * into msg from public.messages m where m.id=previous and m.user_id=uid and m.space_id is null;
      if found then return jsonb_build_object('kind',kind,'message',to_jsonb(msg)-'user_id','created',false); end if;
    end if;
  end if;
  select i.life_pace into pace from public.identity_profile i where i.user_id=uid;
  select left(trim(regexp_replace(o.topic,'[[:cntrl:][:space:]]+',' ','g')),120),o.follow_up_at into topic,due
    from public.open_loops o where o.user_id=uid and o.status='open' and trim(o.topic)<>''
    order by (o.follow_up_at<=clock_timestamp()) desc nulls last, o.updated_at desc, o.id limit 1;
  if nullif(topic,'') is not null and due<=clock_timestamp() then
    kind:='instant_value';
    line:=case when profile.preferred_language='ar' then 'فاكر «'||topic||'»؟ خلّيه خطوة واحدة تتعمل في عشر دقايق.' else 'For “'||topic||'”, pick one step you can finish in ten minutes.' end;
  elsif nullif(topic,'') is not null then
    kind:='curiosity_gap';
    line:=case when profile.preferred_language='ar' then 'فيه زاوية تانية لـ«'||topic||'»: إيه أصغر تجربة ممكن تغيّر رأيك في الموضوع؟' else 'A different angle on “'||topic||'”: what’s the smallest experiment that might change your mind?' end;
  else
    kind:='bold_observation';
    line:=case when profile.preferred_language='ar' then case pace
      when 'fast' then 'السرعة حلوة. بس مش كل حاجة تستاهل تتحط في سباق.'
      when 'calm' then 'أنا مع الدقايق الهادية اللي مفيش وراها أي إنجاز مطلوب.'
      else 'أوقات أحسن حركة إن الواحد يشيل حاجة من الليستة، مش يزوّد واحدة.' end else case pace
      when 'fast' then 'Moving fast is fun. Not everything needs to be a race, though.'
      when 'calm' then 'I’m a fan of quiet minutes that don’t have to accomplish anything.'
      else 'Sometimes the best move is taking something off the list, not adding one more thing.' end end;
  end if;
  insert into public.messages(user_id,role,content,mood_tag) values(uid,'assistant',line,'nudge') returning * into msg;
  insert into public.pulse_logs(user_id,hook_type,message,message_id,is_test) values(uid,kind,line,msg.id,is_manual);
  return jsonb_build_object('kind',kind,'message',to_jsonb(msg)-'user_id','created',true);
end $$;

-- 10A keeps visual pinning/Main Room memory extraction on the main timeline.
create or replace function public.prepare_visual_memory(p_message_id uuid,p_attachment_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); source public.messages; a jsonb; epoch uuid;
  pin mared_private.visual_memories; nearby jsonb; lang text;
begin
  select m.* into source from public.messages m where m.user_id=uid and m.space_id is null and m.id=p_message_id and m.role='user';
  select f.a into a from jsonb_array_elements(source.attachments) f(a)
    where f.a->>'id'=p_attachment_id::text and split_part(f.a->>'storagePath','/',1)=uid::text;
  if a is null then return jsonb_build_object('status','missing'); end if;
  if a->>'mimeType' not in ('image/png','image/jpeg','image/webp','application/pdf') then
    return jsonb_build_object('status','unsupported');
  end if;
  select v.* into pin from mared_private.visual_memories v
    where v.user_id=uid and v.message_id=p_message_id and v.attachment_id=p_attachment_id;
  if found then return jsonb_build_object('status','existing','pin',mared_private.visual_projection(pin)); end if;
  insert into mared_private.memory_state(user_id) values(uid) on conflict do nothing;
  select s.revision into strict epoch from mared_private.memory_state s where s.user_id=uid;
  select p.preferred_language into strict lang from public.user_profiles p where p.user_id=uid;

  -- Two nearest prior messages and the immediately following assistant reply at most.
  -- Oversize neighbors are omitted intact, never truncated before privacy screening.
  with candidates as (
    (select m.id,m.created_at,m.role,m.content,false as is_source from public.messages m
      where m.user_id=uid and m.space_id is null and (m.created_at,m.id)<(source.created_at,source.id)
        and m.created_at>=source.created_at-interval '20 minutes'
      order by m.created_at desc,m.id desc limit 2)
    union all select source.id,source.created_at,source.role,source.content,true
    union all
    (select next.id,next.created_at,next.role,next.content,false from (
      select m.id,m.created_at,m.role,m.content from public.messages m
      where m.user_id=uid and m.space_id is null and (m.created_at,m.id)>(source.created_at,source.id)
        and m.created_at<=source.created_at+interval '20 minutes'
      order by m.created_at,m.id limit 1) next where next.role='assistant')
  )
  select coalesce(jsonb_agg((jsonb_build_object('role',c.role,'text',c.content) ||
    case when c.is_source then '{"source":true}'::jsonb else '{}'::jsonb end) order by c.created_at,c.id),'[]'::jsonb)
    into nearby from candidates c where c.is_source or char_length(c.content)<=640;
  return jsonb_build_object('status','ready','revision',mared_private.visual_capture(epoch,a,source),
    'attachment',a,'context',nearby,'language',lang);
end $$;

create or replace function public.commit_visual_memory(p_user_id uuid,p_revision uuid,p_message_id uuid,p_attachment_id uuid,p_title text,p_summary text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare epoch uuid; source public.messages; a jsonb; pin mared_private.visual_memories;
begin
  if p_user_id is null or p_revision is null or p_message_id is null or p_attachment_id is null then
    return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,82));
  select s.revision into epoch from mared_private.memory_state s where s.user_id=p_user_id;
  select m.* into source from public.messages m where m.user_id=p_user_id and m.space_id is null and m.id=p_message_id and m.role='user' for share;
  select f.a into a from jsonb_array_elements(source.attachments) f(a)
    where f.a->>'id'=p_attachment_id::text and split_part(f.a->>'storagePath','/',1)=p_user_id::text;
  if epoch is null or a is null or p_revision is distinct from mared_private.visual_capture(epoch,a,source) then
    return jsonb_build_object('status','stale');
  end if;
  if a->>'mimeType' not in ('image/png','image/jpeg','image/webp','application/pdf')
    or p_title is null or char_length(p_title) not between 1 and 80 or p_title<>btrim(p_title) or p_title ~ '[[:cntrl:]<>]'
    or p_summary is null or char_length(p_summary) not between 1 and 320 or p_summary<>btrim(p_summary) or p_summary ~ '[[:cntrl:]<>]' then
    return jsonb_build_object('status','invalid');
  end if;
  if not exists(select 1 from mared_private.visual_memories v where v.message_id=p_message_id and v.attachment_id=p_attachment_id)
    and (select count(*) from mared_private.visual_memories v where v.user_id=p_user_id)>=100 then
    return jsonb_build_object('status','limit');
  end if;
  insert into mared_private.visual_memories (user_id,message_id,attachment_id,kind,title,summary)
  values(p_user_id,p_message_id,p_attachment_id,case when a->>'mimeType'='application/pdf' then 'pdf' else 'image' end,p_title,p_summary)
  on conflict(message_id,attachment_id) do nothing returning * into pin;
  if found then return jsonb_build_object('status','saved','pin',mared_private.visual_projection(pin)); end if;
  select v.* into pin from mared_private.visual_memories v
    where v.user_id=p_user_id and v.message_id=p_message_id and v.attachment_id=p_attachment_id;
  if not found then return jsonb_build_object('status','stale'); end if;
  return jsonb_build_object('status','existing','pin',mared_private.visual_projection(pin));
end $$;

create or replace function mared_private.visual_projection(pin mared_private.visual_memories) returns jsonb
language sql stable set search_path='' set timezone='UTC' as $$
  select to_jsonb(pin)-'user_id'-'keywords'-'space_id'
$$;

create or replace function public.list_visual_memories() returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); pins jsonb;
begin
  select coalesce(jsonb_agg(q.pin order by q.created_at desc,q.id desc),'[]'::jsonb) into pins from (
    select mared_private.visual_projection(v) as pin,v.created_at,v.id from mared_private.visual_memories v
    where v.user_id=uid and v.space_id is null order by v.created_at desc,v.id desc limit 8
  ) q;
  return pins;
end $$;

create or replace function public.browse_visual_memories() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(mared_private.visual_projection(v)||jsonb_build_object('attachment',f.a,'keywords',v.keywords)
    order by v.created_at desc,v.id desc),'[]'::jsonb)
  from mared_private.visual_memories v join public.messages m on m.id=v.message_id and m.user_id=v.user_id
    cross join lateral (select a from jsonb_array_elements(m.attachments) a where a->>'id'=v.attachment_id::text limit 1) f
  where v.user_id=mared_private.memory_owner() and v.space_id is null and m.space_id is null
$$;

create or replace function public.apply_memory(p_revision uuid,p_source_message_id uuid,p_patch jsonb) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner(); state mared_private.memory_state%rowtype;
  item jsonb; k text; v jsonb; label text; key_text text; details text;
  loop_status text; new_priority integer; new_resolved boolean; seen text[]; incoming_preferences text[] := '{}';
  bio text; vibe text; pace text; traits jsonb := '{}'::jsonb;
begin
  select * into state from mared_private.memory_state s where s.user_id=uid;
  if state.revision is null or p_revision is distinct from state.revision then return 'stale'; end if;
  if not exists(select 1 from public.messages m where m.id=p_source_message_id and m.user_id=uid and m.role='user' and m.space_id is null) then
    return 'invalid_source';
  end if;
  if exists(select 1 from mared_private.memory_receipts r where r.source_message_id=p_source_message_id and r.user_id=uid) then
    return 'duplicate';
  end if;
  if jsonb_typeof(p_patch) is distinct from 'object' or pg_column_size(p_patch)>16384 or p_patch='{}'::jsonb
    or p_patch - array['bio_summary','vibe_style','life_pace','core_traits','preferences','open_loops','blind_spots'] <> '{}'::jsonb then
    raise exception 'Invalid memory patch' using errcode='22023';
  end if;
  if p_patch ? 'bio_summary' then bio := mared_private.memory_text(p_patch->'bio_summary',600); end if;
  if p_patch ? 'vibe_style' then vibe := mared_private.memory_text(p_patch->'vibe_style',64); end if;
  if p_patch ? 'life_pace' then
    pace := mared_private.memory_text(p_patch->'life_pace',8);
    if pace not in ('calm','balanced','fast') then raise exception 'Invalid life pace' using errcode='22023'; end if;
  end if;
  if p_patch ? 'core_traits' then
    if jsonb_typeof(p_patch->'core_traits') <> 'object' then raise exception 'Invalid traits' using errcode='22023'; end if;
    if (select count(*) from jsonb_each(p_patch->'core_traits')) not between 1 and 8 then raise exception 'Invalid trait count' using errcode='22023'; end if;
    for k,v in select * from jsonb_each(p_patch->'core_traits') loop
      if k !~ '^[a-z][a-z0-9_]{0,23}$' or k in ('constructor','prototype') then raise exception 'Invalid trait key' using errcode='22023'; end if;
      traits := traits || jsonb_build_object(k,mared_private.memory_text(v,120));
    end loop;
  end if;
  if p_patch ? 'preferences' then
    if jsonb_typeof(p_patch->'preferences') <> 'array' then raise exception 'Invalid preferences' using errcode='22023'; end if;
    if jsonb_array_length(p_patch->'preferences') not between 1 and 8 then raise exception 'Invalid preference count' using errcode='22023'; end if;
    for item in select * from jsonb_array_elements(p_patch->'preferences') loop
      incoming_preferences := array_append(incoming_preferences,mared_private.memory_text(item,120));
    end loop;
    update mared_private.memory_state s set preferences=(
      select array_agg(r.label order by r.pos) from (
        select d.label,d.pos from (select distinct on (mared_private.memory_key(x.label)) x.label,x.pos
          from unnest(s.preferences || incoming_preferences) with ordinality x(label,pos)
          order by mared_private.memory_key(x.label),x.pos) d order by d.pos desc limit 8
      ) r
    ) where s.user_id=uid;
  end if;
  if p_patch ? 'open_loops' then
    if jsonb_typeof(p_patch->'open_loops') <> 'array' then raise exception 'Invalid loops' using errcode='22023'; end if;
    if jsonb_array_length(p_patch->'open_loops') not between 1 and 5 then raise exception 'Invalid loop count' using errcode='22023'; end if;
    seen := '{}';
    for item in select * from jsonb_array_elements(p_patch->'open_loops') loop
      if jsonb_typeof(item) <> 'object' or item - array['topic','context','status'] <> '{}'::jsonb then
        raise exception 'Invalid loop' using errcode='22023';
      end if;
      label := mared_private.memory_text(item->'topic',120);
      key_text := mared_private.memory_key(label);
      if key_text=any(seen) then raise exception 'Duplicate loop' using errcode='22023'; end if;
      seen := array_append(seen,key_text);
      details := case when item ? 'context' then mared_private.memory_text(item->'context',280) end;
      loop_status := case when item ? 'status' then mared_private.memory_text(item->'status',8) end;
      if loop_status not in ('open','resolved') then raise exception 'Invalid loop status' using errcode='22023'; end if;
      update public.open_loops l set context=coalesce(details,l.context),status=coalesce(loop_status,l.status)
        where l.user_id=uid and md5(mared_private.memory_key(l.topic))=md5(key_text) and mared_private.memory_key(l.topic)=key_text;
      if not found and loop_status is distinct from 'resolved' then
        insert into public.open_loops(user_id,topic,context) values(uid,label,details);
      end if;
    end loop;
  end if;
  if p_patch ? 'blind_spots' then
    if jsonb_typeof(p_patch->'blind_spots') <> 'array' then raise exception 'Invalid blind spots' using errcode='22023'; end if;
    if jsonb_array_length(p_patch->'blind_spots') not between 1 and 2 then raise exception 'Invalid blind spot count' using errcode='22023'; end if;
    seen := '{}';
    for item in select * from jsonb_array_elements(p_patch->'blind_spots') loop
      if jsonb_typeof(item) <> 'object' or item - array['area','priority','resolved'] <> '{}'::jsonb then
        raise exception 'Invalid blind spot' using errcode='22023';
      end if;
      label := mared_private.memory_text(item->'area',160);
      key_text := mared_private.memory_key(label);
      if key_text=any(seen) then raise exception 'Duplicate blind spot' using errcode='22023'; end if;
      seen := array_append(seen,key_text);
      new_priority := null;
      if item ? 'priority' then
        if (case when jsonb_typeof(item->'priority')='number' then (item->>'priority')::numeric not in (1,2,3,4,5) else true end) then
          raise exception 'Invalid blind spot priority' using errcode='22023';
        end if;
        new_priority := (item->>'priority')::numeric::int;
      end if;
      new_resolved := null;
      if item ? 'resolved' then
        if jsonb_typeof(item->'resolved') <> 'boolean' then raise exception 'Invalid blind spot resolution' using errcode='22023'; end if;
        new_resolved := (item->>'resolved')::boolean;
      end if;
      update public.blind_spots b set priority=coalesce(new_priority,b.priority),resolved=coalesce(new_resolved,b.resolved)
        where b.user_id=uid and md5(mared_private.memory_key(b.area))=md5(key_text) and mared_private.memory_key(b.area)=key_text;
      if not found and new_resolved is distinct from true then
        insert into public.blind_spots(user_id,area,priority) values(uid,label,coalesce(new_priority,1));
      end if;
    end loop;
  end if;
  if bio is not null or vibe is not null or pace is not null or traits <> '{}'::jsonb then
    insert into public.identity_profile(user_id) values(uid) on conflict do nothing;
    update public.identity_profile p set bio_summary=coalesce(bio,p.bio_summary),vibe_style=coalesce(vibe,p.vibe_style),
      life_pace=coalesce(pace,p.life_pace),core_traits=case when traits='{}'::jsonb then p.core_traits else (
        select jsonb_object_agg(t.key,to_jsonb(left(t.value #>> '{}',120))) from (
          select e.key,e.value from jsonb_each(p.core_traits || traits) e
          where e.key ~ '^[a-z][a-z0-9_]{0,23}$' and e.key not in ('constructor','prototype')
            and jsonb_typeof(e.value)='string' order by (traits ? e.key) desc,e.key limit 8
        ) t
      ) end where p.user_id=uid;
  end if;
  insert into mared_private.memory_receipts(source_message_id,user_id) values(p_source_message_id,uid);
  return 'applied';
end $$;

create or replace function mared_private.vault_fence(uid uuid, rev uuid, turn uuid) returns text
language plpgsql set search_path='' as $$
begin
  if not exists(select 1 from mared_private.memory_state s where s.user_id=uid and s.revision=rev) then return 'stale'; end if;
  if not exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.turn_id=turn and c.expires_at>clock_timestamp()
    and (c.space_id is null or exists(select 1 from public.spaces s where s.id=c.space_id and s.user_id=uid and not s.is_archived))) then return 'stale_turn'; end if;
  return null;
end $$;

-- Legacy portable backups replace Main Room data only; full wipe clears every scope.
create or replace function mared_private.wipe_owner_memory(uid uuid, include_spaces boolean) returns void
language plpgsql security definer set search_path='' as $$
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.chat_turns where user_id=uid;
  delete from mared_private.voice_calls where user_id=uid;
  delete from mared_private.memory_receipts where user_id=uid;
  delete from public.messages where user_id=uid and (include_spaces or space_id is null);
  if include_spaces then delete from public.spaces where user_id=uid; end if;
  delete from public.open_loops where user_id=uid;
  delete from public.secrets_vault where user_id=uid;
  delete from public.blind_spots where user_id=uid;
  update public.identity_profile set bio_summary='',vibe_style='friendly_bold',life_pace='balanced',core_traits='{}'::jsonb where user_id=uid;
  update mared_private.memory_state set revision=gen_random_uuid(),preferences='{}' where user_id=uid;
end $$;

revoke all on function mared_private.wipe_owner_memory(uuid,boolean) from public,anon,authenticated,service_role;

create or replace function public.wipe_user_memory() returns void
language sql security definer set search_path='' as $$
  select mared_private.wipe_owner_memory(auth.uid(),true);
$$;

create or replace function public.soul_export(p_pin text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); verdict text; snapshot jsonb;
begin
  verdict:=mared_private.soul_pin(uid,p_pin);
  if verdict is distinct from 'ok' then return jsonb_build_object('status',verdict); end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  select jsonb_build_object(
    'profilePrefs',(select jsonb_build_object('nickname',p.nickname,'preferred_language',p.preferred_language,'preferred_theme',p.preferred_theme,'user_gender',p.user_gender) from public.user_profiles p where p.user_id=uid),
    'companion_settings',(select to_jsonb(c)-'user_id' from public.companion_settings c where c.user_id=uid),
    'identity_profile',(select (to_jsonb(i)-'user_id')||jsonb_build_object('preferences',coalesce((select to_jsonb(s.preferences) from mared_private.memory_state s where s.user_id=uid),'[]'::jsonb)) from public.identity_profile i where i.user_id=uid),
    'open_loops',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.open_loops t where t.user_id=uid),
    'blind_spots',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.blind_spots t where t.user_id=uid),
    'secrets_vault',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.secrets_vault t where t.user_id=uid),
    'spaces',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.spaces t where t.user_id=uid),
    'space_tasks',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.space_tasks t where t.user_id=uid),
    'messages',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.messages t where t.user_id=uid)
  ) into snapshot;
  return jsonb_build_object('status','ok','data',snapshot);
end $$;

-- A full portable restore rebinds every row to the caller and remaps IDs consistently.
create or replace function public.soul_import(p_data jsonb,p_pin text default null) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); verdict text; prop text; i public.identity_profile; c public.companion_settings; settings jsonb;
  has_spaces boolean; space_map jsonb; message_map jsonb;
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
  has_spaces:=p_data ? 'spaces' or p_data ? 'space_tasks';
  if has_spaces then
    if jsonb_typeof(p_data->'spaces') is distinct from 'array' or jsonb_typeof(p_data->'space_tasks') is distinct from 'array' then return 'invalid'; end if;
    if jsonb_array_length(p_data->'spaces')>200000 or jsonb_array_length(p_data->'space_tasks')>200000 then return 'invalid'; end if;
  end if;
  -- Resolve all supplied associations inside the backup, never against live data.
  if exists(select 1 from jsonb_populate_recordset(null::public.messages,p_data->'messages') m
    where m.space_id is not null and (not has_spaces or not exists(select 1
      from jsonb_populate_recordset(null::public.spaces,p_data->'spaces') s where s.id=m.space_id))) then return 'invalid'; end if;
  if has_spaces and exists(select 1 from jsonb_populate_recordset(null::public.space_tasks,p_data->'space_tasks') t
    left join jsonb_populate_recordset(null::public.spaces,p_data->'spaces') s on s.id=t.space_id
    left join jsonb_populate_recordset(null::public.messages,p_data->'messages') m on m.id=t.source_message_id and m.space_id=t.space_id
    where s.id is null or (t.source_message_id is not null and m.id is null)) then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.chat_turns t where t.user_id=uid and t.expires_at>clock_timestamp()) then return 'busy'; end if;
  select * into i from jsonb_populate_record(null::public.identity_profile,p_data->'identity_profile');
  select * into c from jsonb_populate_record(null::public.companion_settings,settings);
  perform mared_private.wipe_owner_memory(uid,has_spaces);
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
  if has_spaces then
    select coalesce(jsonb_object_agg(t.id,case when d.id is null then t.id else gen_random_uuid() end),'{}'::jsonb)
      into space_map from jsonb_populate_recordset(null::public.spaces,p_data->'spaces') t left join public.spaces d on d.id=t.id;
    insert into public.spaces(id,user_id,title,goal,icon,color,is_archived,created_at,updated_at)
      select (space_map->>t.id::text)::uuid,uid,t.title,t.goal,t.icon,t.color,t.is_archived,t.created_at,t.updated_at
      from jsonb_populate_recordset(null::public.spaces,p_data->'spaces') t;
  end if;
  select coalesce(jsonb_object_agg(t.id,case when d.id is null then t.id else gen_random_uuid() end),'{}'::jsonb)
    into message_map from jsonb_populate_recordset(null::public.messages,p_data->'messages') t left join public.messages d on d.id=t.id;
  with mapped as materialized (
    select t.*,(message_map->>t.id::text)::uuid as restored_id,(space_map->>t.space_id::text)::uuid as restored_space
    from jsonb_populate_recordset(null::public.messages,p_data->'messages') t
  ), links as (
    select t.*,r.restored_id as quote_id,
      case when t.role='user' and (r.restored_id is not null or t.reply_to_message_id is null)
        and mared_private.safe_message_quote(t.reply_to_preview,'neutral','[]'::jsonb)
        then mared_private.message_quote_preview(t.reply_to_preview) end as preview
    from mapped t left join mapped r on r.id=t.reply_to_message_id and r.id<>t.id and r.space_id is not distinct from t.space_id
      and mared_private.safe_message_quote(r.content,r.mood_tag,coalesce(r.attachments,'[]'::jsonb))
  )
  insert into public.messages(id,user_id,space_id,role,content,mood_tag,created_at,attachments,user_reaction,companion_reaction,reply_to_message_id,reply_to_preview,voice_note,search_sources)
    select restored_id,uid,restored_space,role,content,mood_tag,created_at,coalesce(attachments,'[]'::jsonb),user_reaction,companion_reaction,
      case when preview is not null then quote_id end,preview,coalesce(voice_note,false),coalesce(search_sources,'[]'::jsonb) from links;
  if has_spaces then
    insert into public.space_tasks(id,user_id,space_id,title,status,due_date,source_message_id,created_at,updated_at)
      select case when d.id is null then t.id else gen_random_uuid() end,uid,(space_map->>t.space_id::text)::uuid,
        t.title,t.status,t.due_date,(message_map->>t.source_message_id::text)::uuid,t.created_at,t.updated_at
      from jsonb_populate_recordset(null::public.space_tasks,p_data->'space_tasks') t left join public.space_tasks d on d.id=t.id;
  end if;
  return 'ok';
end $$;

notify pgrst, 'reload schema';
commit;
