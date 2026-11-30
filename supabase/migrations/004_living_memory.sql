begin;

create table mared_private.memory_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision uuid not null default gen_random_uuid(),
  preferences text[] not null default '{}'
);
create table mared_private.memory_receipts (
  source_message_id uuid primary key references public.messages(id) on delete cascade,
  user_id uuid not null references mared_private.memory_state(user_id) on delete cascade
);
alter table mared_private.memory_state enable row level security;
alter table mared_private.memory_receipts enable row level security;
revoke all on mared_private.memory_state,mared_private.memory_receipts from public,anon,authenticated;
-- Keep old data/RLS, but a direct write could otherwise bypass the wipe epoch.
revoke all on public.identity_profile,public.open_loops,public.blind_spots,public.secrets_vault from public,anon,authenticated;

create function mared_private.memory_clean(v text) returns text
language sql immutable strict set search_path='' as $$
  select btrim(regexp_replace(v,E'[ \\t\\r\\n]+',' ','g'))
$$;
create function mared_private.memory_key(v text) returns text
language sql immutable strict set search_path='' as $$
  select translate(mared_private.memory_clean(v),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')
$$;
create function mared_private.memory_text(v jsonb,n integer) returns text
language plpgsql immutable set search_path='' as $$
declare raw text; clean text;
begin
  if jsonb_typeof(v) is distinct from 'string' then raise exception 'Invalid memory text' using errcode='22023'; end if;
  raw := v #>> '{}';
  clean := mared_private.memory_clean(raw);
  if length(raw)>2*n or length(clean) not between 1 and n or clean ~ '[[:cntrl:]]' then
    raise exception 'Invalid memory text' using errcode='22023';
  end if;
  return clean;
end $$;
create function mared_private.memory_owner() returns uuid
language plpgsql set search_path='' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not exists(select 1 from public.user_profiles p where p.user_id=uid and p.onboarding_completed) then
    raise exception 'Onboarded account required' using errcode='28000';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  return uid;
end $$;

create index memory_loops_rank on public.open_loops(user_id,follow_up_at,updated_at desc,id) where status='open';
create index memory_blind_spots_rank on public.blind_spots(user_id,priority desc,created_at desc,id) where not resolved;
create index memory_loop_key on public.open_loops(user_id,md5(mared_private.memory_key(topic)));
create index memory_blind_spot_key on public.blind_spots(user_id,md5(mared_private.memory_key(area)));
-- Hash only the index key to support arbitrary legacy title lengths; lookups also compare full normalized titles.
create index memory_vault_key on public.secrets_vault(user_id,md5(mared_private.memory_key(title)));

create function public.get_hot_memory() returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner(); state mared_private.memory_state%rowtype;
  profile public.identity_profile%rowtype; loops jsonb; spots jsonb; traits jsonb; prefs text[];
begin
  insert into mared_private.memory_state(user_id) values(uid) on conflict do nothing;
  select * into strict state from mared_private.memory_state s where s.user_id=uid;
  prefs := array(select left(p,120) from unnest(state.preferences[1:8]) p where p is not null);
  select * into profile from public.identity_profile p where p.user_id=uid;
  select coalesce(jsonb_object_agg(t.key,left(t.value #>> '{}',120)),'{}'::jsonb) into traits
    from (select e.key,e.value from jsonb_each(profile.core_traits) e
      where e.key ~ '^[a-z][a-z0-9_]{0,23}$' and e.key not in ('constructor','prototype')
        and jsonb_typeof(e.value)='string' order by e.key limit 8) t;
  select coalesce(jsonb_agg(jsonb_build_object('topic',left(l.topic,120),'context',left(l.context,280))
    order by l.follow_up_at,l.updated_at desc,l.id),'[]'::jsonb) into loops
    from (select o.topic,o.context,o.follow_up_at,o.updated_at,o.id from public.open_loops o
      where o.user_id=uid and o.status='open' order by o.follow_up_at,o.updated_at desc,o.id limit 5) l;
  select coalesce(jsonb_agg(jsonb_build_object('area',left(b.area,160),'priority',least(b.priority,5))
    order by b.priority desc,b.created_at desc,b.id),'[]'::jsonb) into spots
    from (select s.area,s.priority,s.created_at,s.id from public.blind_spots s
      where s.user_id=uid and not s.resolved order by s.priority desc,s.created_at desc,s.id limit 2) b;
  return jsonb_build_object('revision',state.revision,'bio_summary',left(coalesce(profile.bio_summary,''),600),
    'vibe_style',left(coalesce(profile.vibe_style,'friendly_bold'),64),'life_pace',coalesce(profile.life_pace,'balanced'),
    'core_traits',traits,'preferences',prefs,'open_loops',loops,'blind_spots',spots);
end $$;

create function public.apply_memory(p_revision uuid,p_source_message_id uuid,p_patch jsonb) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner(); state mared_private.memory_state%rowtype;
  item jsonb; k text; v jsonb; label text; key_text text; details text;
  loop_status text; new_priority integer; new_resolved boolean; seen text[]; incoming_preferences text[] := '{}';
  bio text; vibe text; pace text; traits jsonb := '{}'::jsonb;
begin
  select * into state from mared_private.memory_state s where s.user_id=uid;
  if state.revision is null or p_revision is distinct from state.revision then return 'stale'; end if;
  if not exists(select 1 from public.messages m where m.id=p_source_message_id and m.user_id=uid and m.role='user') then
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

-- Caller holds the owner's transaction lock; NULL means both fences passed.
create function mared_private.vault_fence(uid uuid, rev uuid, turn uuid) returns text
language plpgsql set search_path='' as $$
begin
  if not exists(select 1 from mared_private.memory_state s where s.user_id=uid and s.revision=rev) then return 'stale'; end if;
  if not exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.turn_id=turn and c.expires_at>clock_timestamp()) then return 'stale_turn'; end if;
  return null;
end $$;

create function public.vault_save(p_revision uuid,p_turn_id uuid,p_title text,p_content text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner(); fence text; label text; key_text text; matches uuid[]; entry_id uuid;
begin
  fence := mared_private.vault_fence(uid,p_revision,p_turn_id);
  if fence is not null then return jsonb_build_object('status',fence); end if;
  label := mared_private.memory_clean(p_title);
  if p_title is null or length(p_title)>240 or length(label) not between 1 and 120 or label ~ '[[:cntrl:]]'
     or p_content is null or length(p_content) not between 1 and 3000 or mared_private.memory_clean(p_content)='' then
    return jsonb_build_object('status','invalid');
  end if;
  key_text := mared_private.memory_key(label);
  select array(select s.id from public.secrets_vault s where s.user_id=uid and
    md5(mared_private.memory_key(s.title))=md5(key_text) and mared_private.memory_key(s.title)=key_text limit 2) into matches;
  if cardinality(matches)>1 then return jsonb_build_object('status','ambiguous'); end if;
  if cardinality(matches)=1 then return jsonb_build_object('status','exists'); end if;
  insert into public.secrets_vault(user_id,title,content,tags) values(uid,label,p_content,array(
    select distinct lower(hit[1]) from regexp_matches(label||' '||p_content,'(?:^|[[:space:]])#([[:alnum:]_-]{1,32})(?=$|[[:space:][:punct:]])','g') as hit
    order by 1 limit 8
  )) returning id into entry_id;
  return jsonb_build_object('status','saved','key',entry_id);
end $$;

create function public.vault_recall(p_revision uuid,p_turn_id uuid,p_query text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner(); fence text; key_text text; query_id uuid; matches uuid[]; entry public.secrets_vault%rowtype;
begin
  fence := mared_private.vault_fence(uid,p_revision,p_turn_id);
  if fence is not null then return jsonb_build_object('status',fence); end if;
  key_text := mared_private.memory_key(p_query);
  if p_query is null or length(p_query)>240 or length(key_text) not between 1 and 120 or key_text ~ '[[:cntrl:]]' then
    return jsonb_build_object('status','invalid');
  end if;
  if key_text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then query_id := key_text::uuid; end if;
  select array(select s.id from public.secrets_vault s where s.user_id=uid and (
    s.id=query_id or (md5(mared_private.memory_key(s.title))=md5(key_text) and mared_private.memory_key(s.title)=key_text)) limit 2) into matches;
  if cardinality(matches)>1 then return jsonb_build_object('status','ambiguous'); end if;
  if cardinality(matches)=0 then return jsonb_build_object('status','missing'); end if;
  select * into strict entry from public.secrets_vault s where s.user_id=uid and s.id=matches[1];
  if length(entry.title)>120 or length(entry.content)>3000 then return jsonb_build_object('status','invalid'); end if;
  return jsonb_build_object('status','found','title',entry.title,'content',entry.content);
end $$;

-- Preserve all Sprint 2 wipe effects, adding epoch rotation and extraction receipt removal.
create or replace function public.wipe_user_memory() returns void
language plpgsql security definer set search_path='' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  delete from mared_private.chat_turns where user_id=uid;
  delete from mared_private.memory_receipts where user_id=uid;
  delete from public.messages where user_id=uid;
  delete from public.open_loops where user_id=uid;
  delete from public.secrets_vault where user_id=uid;
  delete from public.blind_spots where user_id=uid;
  update public.identity_profile set bio_summary='',vibe_style='friendly_bold',life_pace='balanced',core_traits='{}'::jsonb where user_id=uid;
  update mared_private.memory_state set revision=gen_random_uuid(),preferences='{}' where user_id=uid;
end $$;

revoke all on function mared_private.memory_clean(text),mared_private.memory_key(text),mared_private.memory_text(jsonb,integer),
  mared_private.memory_owner(),mared_private.vault_fence(uuid,uuid,uuid) from public,anon,authenticated;
revoke all on function public.get_hot_memory(),public.apply_memory(uuid,uuid,jsonb),public.vault_save(uuid,uuid,text,text),
  public.vault_recall(uuid,uuid,text),public.wipe_user_memory() from public,anon,authenticated;
grant execute on function public.get_hot_memory(),public.apply_memory(uuid,uuid,jsonb),public.vault_save(uuid,uuid,text,text),
  public.vault_recall(uuid,uuid,text),public.wipe_user_memory() to authenticated;

commit;
