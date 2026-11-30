begin;

-- This changes the default for future companions only, not existing rows or stable preset IDs.
alter table public.companion_settings alter column companion_name set default 'آدم';

create function mared_private.soul_pin(uid uuid, pin text) returns text
language plpgsql security definer set search_path='' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,17));
  if not public.has_privacy_pin() then return 'ok'; end if;
  if pin is null or pin !~ '^[0-9]{4}$' then return 'pin_required'; end if;
  return public.verify_privacy_pin(pin);
end $$;

create function public.soul_export(p_pin text default null) returns jsonb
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
    'messages',(select coalesce(jsonb_agg(to_jsonb(t)-'user_id' order by t.created_at,t.id),'[]'::jsonb) from public.messages t where t.user_id=uid)
  ) into snapshot;
  return jsonb_build_object('status','ok','data',snapshot);
end $$;

create function public.soul_import(p_data jsonb,p_pin text default null) returns text
language plpgsql security definer set search_path='' as $$
declare uid uuid:=mared_private.memory_owner(); verdict text; prop text; i public.identity_profile; c public.companion_settings;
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
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.chat_turns t where t.user_id=uid and t.expires_at>clock_timestamp()) then return 'busy'; end if;
  select * into i from jsonb_populate_record(null::public.identity_profile,p_data->'identity_profile');
  select * into c from jsonb_populate_record(null::public.companion_settings,p_data->'companion_settings');
  perform public.wipe_user_memory();
  update public.user_profiles set nickname=p_data->'profilePrefs'->>'nickname',
    user_gender=p_data->'profilePrefs'->>'user_gender',preferred_language=p_data->'profilePrefs'->>'preferred_language',
    preferred_theme=p_data->'profilePrefs'->>'preferred_theme' where user_id=uid;
  delete from public.companion_settings where user_id=uid;
  insert into public.companion_settings(user_id,companion_name,companion_gender,avatar_preset,aura_color,updated_at)
    values(uid,c.companion_name,c.companion_gender,c.avatar_preset,c.aura_color,c.updated_at);
  delete from public.identity_profile where user_id=uid;
  insert into public.identity_profile(user_id,bio_summary,vibe_style,life_pace,core_traits,updated_at)
    values(uid,i.bio_summary,i.vibe_style,i.life_pace,i.core_traits,i.updated_at);
  insert into mared_private.memory_state(user_id,preferences) values(uid,array(select jsonb_array_elements_text(p_data->'identity_profile'->'preferences')))
    on conflict(user_id) do update set revision=gen_random_uuid(),preferences=excluded.preferences;
  -- Original IDs are retained where possible; conflicts with another profile are remapped.
  insert into public.open_loops(id,user_id,topic,context,status,follow_up_at,created_at,updated_at)
    select case when exists(select 1 from public.open_loops d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.topic,t.context,t.status,t.follow_up_at,t.created_at,t.updated_at
    from jsonb_populate_recordset(null::public.open_loops,p_data->'open_loops') t;
  insert into public.blind_spots(id,user_id,area,priority,resolved,created_at)
    select case when exists(select 1 from public.blind_spots d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.area,t.priority,t.resolved,t.created_at
    from jsonb_populate_recordset(null::public.blind_spots,p_data->'blind_spots') t;
  insert into public.secrets_vault(id,user_id,title,content,tags,created_at)
    select case when exists(select 1 from public.secrets_vault d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.title,t.content,t.tags,t.created_at
    from jsonb_populate_recordset(null::public.secrets_vault,p_data->'secrets_vault') t;
  insert into public.messages(id,user_id,role,content,mood_tag,created_at)
    select case when exists(select 1 from public.messages d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.role,t.content,t.mood_tag,t.created_at
    from jsonb_populate_recordset(null::public.messages,p_data->'messages') t;
  return 'ok';
end $$;

revoke all on function mared_private.soul_pin(uuid,text),public.soul_export(text),public.soul_import(jsonb,text) from public,anon,authenticated,service_role;
grant execute on function public.soul_export(text),public.soul_import(jsonb,text) to authenticated;
commit;
