-- Memory Mirror (not applied to any hosted target). Only functions: no backfill,
-- table/column changes, or snapshot-format changes. Revert by dropping these three RPCs.
begin;

create function public.get_memory_mirror() returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner();
  profile public.identity_profile%rowtype; state mared_private.memory_state%rowtype;
  traits jsonb; preferences jsonb; loops jsonb; vault_count bigint;
begin
  select * into profile from public.identity_profile p where p.user_id=uid;
  select * into state from mared_private.memory_state s where s.user_id=uid;
  select coalesce(jsonb_object_agg(t.key,left(t.value #>> '{}',120)),'{}'::jsonb) into traits
    from (select e.key,e.value from jsonb_each(profile.core_traits) e
      where e.key ~ '^[a-z][a-z0-9_]{0,23}$' and e.key not in ('constructor','prototype')
        and jsonb_typeof(e.value)='string' order by e.key limit 8) t;
  select coalesce(jsonb_agg(jsonb_build_object('position',p.pos,'value',left(p.label,120)) order by p.pos),'[]'::jsonb) into preferences
    from unnest(state.preferences[1:8]) with ordinality p(label,pos) where p.label is not null;
  select coalesce(jsonb_agg(jsonb_build_object('id',l.id,'topic',left(l.topic,120),'context',left(l.context,280))
    order by l.follow_up_at,l.updated_at desc,l.id),'[]'::jsonb) into loops
    from (select o.id,o.topic,o.context,o.follow_up_at,o.updated_at from public.open_loops o
      where o.user_id=uid and o.status='open' order by o.follow_up_at,o.updated_at desc,o.id limit 20) l;
  select count(*) into vault_count from public.secrets_vault v where v.user_id=uid;
  return jsonb_build_object('revision',state.revision,'bio_summary',left(coalesce(profile.bio_summary,''),600),
    'life_pace',coalesce(profile.life_pace,'balanced'),'core_traits',traits,'preferences',preferences,
    'open_loops',loops,'vault_count',vault_count);
end $$;

create function public.update_memory_mirror(p_revision uuid,p_change jsonb) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner();
  state mared_private.memory_state%rowtype; profile public.identity_profile%rowtype;
  kind text; trait_key text; loop_id uuid; loop_action text; position_no integer;
  max_len integer := 120; expected text; before_value text; next_value text; allowed_keys text[];
begin
  select * into state from mared_private.memory_state s where s.user_id=uid;
  if p_revision is distinct from state.revision then return 'stale'; end if;
  if jsonb_typeof(p_change) is distinct from 'object' or pg_column_size(p_change)>8192
    or jsonb_typeof(p_change->'kind') is distinct from 'string' then
    raise exception 'Invalid mirror change' using errcode='22023';
  end if;
  kind := p_change->>'kind';
  allowed_keys := case kind
    when 'bio' then array['kind','expected','value']
    when 'pace' then array['kind','expected','value']
    when 'trait' then array['kind','key','expected','value']
    when 'preference' then array['kind','position','expected','value']
    when 'loop' then array['kind','id','action']
  end;
  if allowed_keys is null or not (p_change ?& allowed_keys) or p_change - allowed_keys <> '{}'::jsonb then
    raise exception 'Invalid mirror change' using errcode='22023';
  end if;

  if kind='loop' then
    loop_action := p_change->>'action';
    if jsonb_typeof(p_change->'id') is distinct from 'string' or
      (p_change->>'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' or
      jsonb_typeof(p_change->'action') is distinct from 'string' or loop_action not in ('resolve','delete') then
      raise exception 'Invalid loop change' using errcode='22023';
    end if;
    loop_id := (p_change->>'id')::uuid;
    if loop_action='resolve' then
      update public.open_loops l set status='resolved' where l.user_id=uid and l.id=loop_id and l.status='open';
    else
      delete from public.open_loops l where l.user_id=uid and l.id=loop_id and l.status='open';
    end if;
    if not found then return 'missing'; end if;
  else
    select * into profile from public.identity_profile p where p.user_id=uid;
    if kind='bio' then
      max_len := 600;
      before_value := left(coalesce(profile.bio_summary,''),max_len);
    elsif kind='pace' then
      max_len := 8;
      before_value := coalesce(profile.life_pace,'balanced');
    elsif kind='trait' then
      trait_key := p_change->>'key';
      if jsonb_typeof(p_change->'key') is distinct from 'string' or trait_key !~ '^[a-z][a-z0-9_]{0,23}$'
         or trait_key in ('constructor','prototype') then
        raise exception 'Invalid trait key' using errcode='22023';
      end if;
      if jsonb_typeof(profile.core_traits->trait_key)='string' then
        before_value := left(profile.core_traits->>trait_key,max_len);
      end if;
    else
      -- Ordinality is paired with the displayed value: an extractor may change the
      -- array without rotating its epoch, so an index by itself is not a safe selector.
      if jsonb_typeof(p_change->'position') is distinct from 'number' or (p_change->>'position') !~ '^[1-8]$' then
        raise exception 'Invalid preference position' using errcode='22023';
      end if;
      position_no := (p_change->>'position')::integer;
      before_value := left(state.preferences[position_no],max_len);
    end if;
    expected := p_change->>'expected';
    if jsonb_typeof(p_change->'expected') is distinct from 'string' or length(expected)>max_len then
      raise exception 'Invalid expected value' using errcode='22023';
    end if;
    if p_change->'value'<>'null'::jsonb then
      next_value := mared_private.memory_text(p_change->'value',max_len);
    elsif kind='bio' then
      next_value := '';
    end if;
    if kind='pace' and (next_value is null or next_value not in ('calm','balanced','fast')) then
      raise exception 'Invalid life pace' using errcode='22023';
    end if;
    if expected is distinct from before_value then return 'stale'; end if;
    if next_value is not distinct from before_value then return 'unchanged'; end if;

    if kind='preference' then
      if next_value is not null and exists(select 1 from unnest(state.preferences) with ordinality x(label,pos)
        where x.pos<>position_no and mared_private.memory_key(x.label)=mared_private.memory_key(next_value)) then
        return 'duplicate';
      end if;
      update mared_private.memory_state s set preferences=array(
        select case when x.pos=position_no then next_value else x.label end
        from unnest(s.preferences) with ordinality x(label,pos)
        where x.pos<>position_no or next_value is not null order by x.pos
      ) where s.user_id=uid;
    else
      insert into public.identity_profile(user_id) values(uid) on conflict do nothing;
      if kind='bio' then
        update public.identity_profile p set bio_summary=next_value where p.user_id=uid;
      elsif kind='pace' then
        update public.identity_profile p set life_pace=next_value where p.user_id=uid;
      else
        update public.identity_profile p set core_traits=case when next_value is null then p.core_traits - trait_key
          else jsonb_set(p.core_traits,array[trait_key],to_jsonb(next_value),false) end where p.user_id=uid;
      end if;
    end if;
  end if;
  -- Same owner advisory lock and state row as the extractor, vault and wipe.
  -- Existing preferences/receipts/snapshots are unchanged apart from the targeted edit.
  insert into mared_private.memory_state(user_id) values(uid)
    on conflict(user_id) do update set revision=gen_random_uuid();
  return 'applied';
end $$;

create function public.get_memory_vault_titles(p_pin text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner(); verdict text; titles jsonb;
begin
  -- Serialize with enrollment/change (including the case where no PIN row exists).
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,17));
  if public.has_privacy_pin() then
    if p_pin is null then return jsonb_build_object('status','pin_required'); end if;
    if length(p_pin)<>4 or p_pin !~ '^[0-9]{4}$' then return jsonb_build_object('status','invalid'); end if;
    verdict := public.verify_privacy_pin(p_pin);
    -- Do not throw for a wrong PIN: the shared attempt counter must commit.
    if verdict='invalid' or verdict='blocked' then return jsonb_build_object('status',verdict); end if;
    if verdict is distinct from 'ok' then return jsonb_build_object('status','pin_required'); end if;
  end if;
  select coalesce(jsonb_agg(left(v.title,120) order by v.created_at desc,v.id),'[]'::jsonb) into titles
    from (select s.title,s.created_at,s.id from public.secrets_vault s
      where s.user_id=uid order by s.created_at desc,s.id limit 20) v;
  return jsonb_build_object('status','ok','titles',titles);
end $$;

revoke all on function public.get_memory_mirror(),public.update_memory_mirror(uuid,jsonb),public.get_memory_vault_titles(text)
  from public,anon,authenticated;
grant execute on function public.get_memory_mirror(),public.update_memory_mirror(uuid,jsonb),public.get_memory_vault_titles(text)
  to authenticated;

commit;
