begin;

-- Resolve only persisted, owner-bound attachment metadata. Text attachments are
-- canonical too, but the visual RPCs do not accept them as pin sources.
create or replace function mared_private.space_visual_attachment(p_uid uuid,p_attachments jsonb,p_attachment_id uuid) returns jsonb
language sql immutable set search_path='' as $$
  select f.item from jsonb_array_elements(p_attachments) f(item)
  where f.item->>'id'=p_attachment_id::text and split_part(f.item->>'storagePath','/',1)=p_uid::text
    and public.valid_message_attachments(jsonb_build_array(f.item))
  limit 1;
$$;
revoke all on function mared_private.space_visual_attachment(uuid,jsonb,uuid) from public,anon,authenticated,service_role;

create or replace function public.list_space_visual_memories(p_space_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare uid uuid:=auth.uid(); cards jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  select coalesce(jsonb_agg(q.card order by q.created_at desc,q.id desc),'[]'::jsonb) into cards from (
    select mared_private.visual_projection(v)||jsonb_build_object('attachment',a.item) as card,v.created_at,v.id
    from public.spaces s
      join mared_private.visual_memories v on v.user_id=s.user_id and v.space_id=s.id
      join public.messages m on m.id=v.message_id and m.user_id=s.user_id and m.space_id=s.id and m.role='user'
      cross join lateral (select mared_private.space_visual_attachment(uid,m.attachments,v.attachment_id) as item) a
    where s.user_id=uid and s.id=p_space_id and not s.is_archived
      and ((v.kind='image' and a.item->>'mimeType' in ('image/png','image/jpeg','image/webp'))
        or (v.kind='pdf' and a.item->>'mimeType'='application/pdf'))
    order by v.created_at desc,v.id desc limit 100
  ) q;
  return cards;
end $$;
revoke all on function public.list_space_visual_memories(uuid) from public,anon,authenticated,service_role;
grant execute on function public.list_space_visual_memories(uuid) to authenticated;

create or replace function mared_private.space_visual_capture(epoch uuid,a jsonb,source public.messages) returns uuid
language sql stable set search_path='' as $$
  select left(encode(sha256(convert_to(jsonb_build_array(
    'space-visual-memory',source.space_id,mared_private.visual_capture(epoch,a,source))::text,'UTF8')),'hex'),32)::uuid;
$$;
revoke all on function mared_private.space_visual_capture(uuid,jsonb,public.messages) from public,anon,authenticated,service_role;

create or replace function public.prepare_space_visual_memory(p_space_id uuid,p_message_id uuid,p_attachment_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); source public.messages; a jsonb; epoch uuid;
  pin mared_private.visual_memories; nearby jsonb; lang text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  perform 1 from public.spaces s where s.user_id=uid and s.id=p_space_id and not s.is_archived for share;
  if not found then return jsonb_build_object('status','missing'); end if;
  select m.* into source from public.messages m
    where m.user_id=uid and m.space_id=p_space_id and m.id=p_message_id and m.role='user';
  a:=mared_private.space_visual_attachment(uid,source.attachments,p_attachment_id);
  if a is null then return jsonb_build_object('status','missing'); end if;
  if a->>'mimeType' not in ('image/png','image/jpeg','image/webp','application/pdf') then
    return jsonb_build_object('status','unsupported');
  end if;
  select v.* into pin from mared_private.visual_memories v where v.user_id=uid
    and v.space_id=p_space_id and v.message_id=p_message_id and v.attachment_id=p_attachment_id;
  if found then return jsonb_build_object('status','existing','pin',mared_private.visual_projection(pin)); end if;
  insert into mared_private.memory_state(user_id) values(uid) on conflict do nothing;
  select s.revision into strict epoch from mared_private.memory_state s where s.user_id=uid;
  select p.preferred_language into lang from public.user_profiles p where p.user_id=uid;

  -- Preserve Main Room's small context window, but never read across Spaces.
  with candidates as (
    (select m.id,m.created_at,m.role,m.content,false as is_source from public.messages m
      where m.user_id=uid and m.space_id=p_space_id and (m.created_at,m.id)<(source.created_at,source.id)
        and m.created_at>=source.created_at-interval '20 minutes'
      order by m.created_at desc,m.id desc limit 2)
    union all select source.id,source.created_at,source.role,source.content,true
    union all
    (select next.id,next.created_at,next.role,next.content,false from (
      select m.id,m.created_at,m.role,m.content from public.messages m
      where m.user_id=uid and m.space_id=p_space_id and (m.created_at,m.id)>(source.created_at,source.id)
        and m.created_at<=source.created_at+interval '20 minutes'
      order by m.created_at,m.id limit 1) next where next.role='assistant')
  )
  select coalesce(jsonb_agg((jsonb_build_object('role',c.role,'text',c.content) ||
    case when c.is_source then '{"source":true}'::jsonb else '{}'::jsonb end) order by c.created_at,c.id),'[]'::jsonb)
    into nearby from candidates c where c.is_source or char_length(c.content)<=640;
  return jsonb_build_object('status','ready','revision',mared_private.space_visual_capture(epoch,a,source),
    'attachment',a,'context',nearby,'language',coalesce(lang,'ar'));
end $$;
revoke all on function public.prepare_space_visual_memory(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.prepare_space_visual_memory(uuid,uuid,uuid) to authenticated;

create or replace function public.commit_space_visual_memory(p_space_id uuid,p_message_id uuid,p_attachment_id uuid,
  p_revision uuid,p_title text,p_summary text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); epoch uuid; source public.messages; a jsonb; pin mared_private.visual_memories;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_space_id is null or p_message_id is null or p_attachment_id is null or p_revision is null then
    return jsonb_build_object('status','invalid');
  end if;
  -- Same lock and order as archive/delete/wipe: owner, Space, source.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  perform 1 from public.spaces s where s.user_id=uid and s.id=p_space_id and not s.is_archived for share;
  if not found then return jsonb_build_object('status','stale'); end if;
  select s.revision into epoch from mared_private.memory_state s where s.user_id=uid;
  select m.* into source from public.messages m
    where m.user_id=uid and m.space_id=p_space_id and m.id=p_message_id and m.role='user' for share;
  a:=mared_private.space_visual_attachment(uid,source.attachments,p_attachment_id);
  if epoch is null or a is null or p_revision is distinct from mared_private.space_visual_capture(epoch,a,source) then
    return jsonb_build_object('status','stale');
  end if;
  if a->>'mimeType' not in ('image/png','image/jpeg','image/webp','application/pdf')
    or p_title is null or char_length(p_title) not between 1 and 80 or p_title<>btrim(p_title) or p_title ~ '[[:cntrl:]<>]'
    or p_summary is null or char_length(p_summary) not between 1 and 320 or p_summary<>btrim(p_summary) or p_summary ~ '[[:cntrl:]<>]' then
    return jsonb_build_object('status','invalid');
  end if;
  if not exists(select 1 from mared_private.visual_memories v where v.user_id=uid and v.space_id=p_space_id
      and v.message_id=p_message_id and v.attachment_id=p_attachment_id)
    and (select count(*) from mared_private.visual_memories v where v.user_id=uid and v.space_id is not null)>=100 then
    return jsonb_build_object('status','limit');
  end if;
  insert into mared_private.visual_memories (user_id,space_id,message_id,attachment_id,kind,title,summary)
  values(uid,p_space_id,p_message_id,p_attachment_id,case when a->>'mimeType'='application/pdf' then 'pdf' else 'image' end,p_title,p_summary)
  on conflict(message_id,attachment_id) do nothing returning * into pin;
  if found then return jsonb_build_object('status','saved','pin',mared_private.visual_projection(pin)); end if;
  select v.* into pin from mared_private.visual_memories v where v.user_id=uid and v.space_id=p_space_id
    and v.message_id=p_message_id and v.attachment_id=p_attachment_id;
  if not found then return jsonb_build_object('status','stale'); end if;
  return jsonb_build_object('status','existing','pin',mared_private.visual_projection(pin));
end $$;
revoke all on function public.commit_space_visual_memory(uuid,uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.commit_space_visual_memory(uuid,uuid,uuid,uuid,text,text) to authenticated;

-- Keep the Main Room's existing 100-pin capacity independent of Space pins.
-- Everything else (including the original service-role grant) is unchanged.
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
    and (select count(*) from mared_private.visual_memories v where v.user_id=p_user_id and v.space_id is null)>=100 then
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

create or replace function public.delete_space_visual_memory(p_space_id uuid,p_id uuid) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  perform 1 from public.spaces s where s.user_id=uid and s.id=p_space_id and not s.is_archived for share;
  if not found then return 'missing'; end if;
  delete from mared_private.visual_memories v where v.user_id=uid and v.space_id=p_space_id and v.id=p_id;
  if not found then return 'missing'; end if;
  -- Reuse the existing epoch so an earlier capture cannot undo a successful unpin.
  -- The source message and its Storage object remain untouched.
  update mared_private.memory_state s set revision=gen_random_uuid() where s.user_id=uid;
  return 'deleted';
end $$;
revoke all on function public.delete_space_visual_memory(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.delete_space_visual_memory(uuid,uuid) to authenticated;

-- The legacy Main Room entrypoint must not bypass the active-Space check.
create or replace function public.delete_visual_memory(p_id uuid) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner();
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.visual_memories v where v.user_id=uid and v.space_id is null and v.id=p_id;
  if not found then return 'missing'; end if;
  update mared_private.memory_state s set revision=gen_random_uuid() where s.user_id=uid;
  return 'deleted';
end $$;

notify pgrst, 'reload schema';
commit;
