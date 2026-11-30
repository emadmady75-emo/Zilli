begin;

-- Local migration; apply after 011/012. Existing message deletion (including wipe and
-- portable import's replacement wipe) cascades pins. Existing memory revisions fence
-- work started before wipe, even if an import restores the same message IDs later.
create table mared_private.visual_memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  attachment_id uuid not null,
  kind text not null check(kind in ('image','pdf')),
  title text not null check(char_length(title) between 1 and 80 and title=btrim(title) and title !~ '[[:cntrl:]<>]'),
  summary text not null check(char_length(summary) between 1 and 320 and summary=btrim(summary) and summary !~ '[[:cntrl:]<>]'),
  keywords text[] generated always as ((regexp_split_to_array(lower(title),'[[:space:]]+'))[1:8]) stored,
  created_at timestamptz not null default clock_timestamp(),
  unique(message_id,attachment_id)
);
create index visual_memories_owner_latest on mared_private.visual_memories(user_id,created_at desc,id desc);
alter table mared_private.visual_memories enable row level security;
revoke all on mared_private.visual_memories from public,anon,authenticated,service_role;

create function mared_private.visual_projection(pin mared_private.visual_memories) returns jsonb
language sql stable set search_path='' set timezone='UTC' as $$
  select to_jsonb(pin)-'user_id'-'keywords'
$$;

-- Only owner-canonical persisted attachment metadata is eligible. The capture token
-- also commits to its exact metadata and source text, because owned messages can be
-- edited outside the route. It contains the existing wipe epoch, not another clock.
create function mared_private.visual_capture(epoch uuid, a jsonb, m public.messages) returns uuid
language sql stable set search_path='' set timezone='UTC' as $$
  select left(encode(sha256(convert_to(jsonb_build_array(epoch,a,m.id,m.user_id,m.created_at,m.content)::text,'UTF8')),'hex'),32)::uuid
$$;

create function public.prepare_visual_memory(p_message_id uuid,p_attachment_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); source public.messages; a jsonb; epoch uuid;
  pin mared_private.visual_memories; nearby jsonb; lang text;
begin
  select m.* into source from public.messages m where m.user_id=uid and m.id=p_message_id and m.role='user';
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
      where m.user_id=uid and (m.created_at,m.id)<(source.created_at,source.id)
        and m.created_at>=source.created_at-interval '20 minutes'
      order by m.created_at desc,m.id desc limit 2)
    union all select source.id,source.created_at,source.role,source.content,true
    union all
    (select next.id,next.created_at,next.role,next.content,false from (
      select m.id,m.created_at,m.role,m.content from public.messages m
      where m.user_id=uid and (m.created_at,m.id)>(source.created_at,source.id)
        and m.created_at<=source.created_at+interval '20 minutes'
      order by m.created_at,m.id limit 1) next where next.role='assistant')
  )
  select coalesce(jsonb_agg((jsonb_build_object('role',c.role,'text',c.content) ||
    case when c.is_source then '{"source":true}'::jsonb else '{}'::jsonb end) order by c.created_at,c.id),'[]'::jsonb)
    into nearby from candidates c where c.is_source or char_length(c.content)<=640;
  return jsonb_build_object('status','ready','revision',mared_private.visual_capture(epoch,a,source),
    'attachment',a,'context',nearby,'language',lang);
end $$;

-- The browser cannot supply a title/summary directly: only the authenticated route's
-- isolated service client can finalize, with its verified owner and captured token.
create function public.commit_visual_memory(p_user_id uuid,p_revision uuid,p_message_id uuid,p_attachment_id uuid,p_title text,p_summary text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare epoch uuid; source public.messages; a jsonb; pin mared_private.visual_memories;
begin
  if p_user_id is null or p_revision is null or p_message_id is null or p_attachment_id is null then
    return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,82));
  select s.revision into epoch from mared_private.memory_state s where s.user_id=p_user_id;
  select m.* into source from public.messages m where m.user_id=p_user_id and m.id=p_message_id and m.role='user' for share;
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

create function public.list_visual_memories() returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); pins jsonb;
begin
  select coalesce(jsonb_agg(q.pin order by q.created_at desc,q.id desc),'[]'::jsonb) into pins from (
    select mared_private.visual_projection(v) as pin,v.created_at,v.id from mared_private.visual_memories v
    where v.user_id=uid order by v.created_at desc,v.id desc limit 8
  ) q;
  return pins;
end $$;

create function public.delete_visual_memory(p_id uuid) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner();
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.visual_memories v where v.user_id=uid and v.id=p_id;
  if not found then return 'missing'; end if;
  -- Prevent an earlier duplicate request still awaiting AI from undoing this deletion.
  update mared_private.memory_state s set revision=gen_random_uuid() where s.user_id=uid;
  return 'deleted';
end $$;

-- Resolve metadata from the current owner message, not a separately saved URL.
create function public.browse_visual_memories() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(mared_private.visual_projection(v)||jsonb_build_object('attachment',f.a,'keywords',v.keywords)
    order by v.created_at desc,v.id desc),'[]'::jsonb)
  from mared_private.visual_memories v join public.messages m on m.id=v.message_id and m.user_id=v.user_id
    cross join lateral (select a from jsonb_array_elements(m.attachments) a where a->>'id'=v.attachment_id::text limit 1) f
  where v.user_id=mared_private.memory_owner()
$$;
revoke all on function public.browse_visual_memories() from public,anon,authenticated,service_role;
grant execute on function public.browse_visual_memories() to authenticated;

revoke all on function mared_private.visual_projection(mared_private.visual_memories),mared_private.visual_capture(uuid,jsonb,public.messages),
  public.prepare_visual_memory(uuid,uuid),public.commit_visual_memory(uuid,uuid,uuid,uuid,text,text),
  public.list_visual_memories(),public.delete_visual_memory(uuid) from public,anon,authenticated,service_role;
grant execute on function public.prepare_visual_memory(uuid,uuid),public.list_visual_memories(),public.delete_visual_memory(uuid) to authenticated;
grant execute on function public.commit_visual_memory(uuid,uuid,uuid,uuid,text,text) to service_role;

commit;
