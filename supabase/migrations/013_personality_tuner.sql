begin;

create function mared_private.valid_personality_tuner(tuner jsonb) returns boolean
language sql immutable set search_path='' as $$
  select case when jsonb_typeof(tuner)='object' then
    tuner ?& array['mood','honesty','replyLength']
    and tuner - array['mood','honesty','replyLength'] = '{}'::jsonb
    and not exists (
      select 1 from jsonb_each(tuner) as slider(key,value)
      where not case when jsonb_typeof(value)='number' then
        (value #>> '{}')::numeric between 0 and 100
        and trunc((value #>> '{}')::numeric)=(value #>> '{}')::numeric
      else false end
    )
  else false end;
$$;

alter table public.companion_settings
  add column personality_tuner jsonb not null default '{"mood":45,"honesty":65,"replyLength":45}'::jsonb,
  add column reduced_motion boolean not null default false,
  add constraint companion_personality_tuner_valid check (mared_private.valid_personality_tuner(personality_tuner));

-- Legacy signatures remain callable without clearing these settings.
create function public.save_companion(p_nickname text,p_name text,p_gender text,p_avatar text,p_aura text,p_user_gender text,
  p_personality_tuner jsonb,p_reduced_motion boolean)
returns void language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if not mared_private.valid_personality_tuner(p_personality_tuner) or p_reduced_motion is null then
    raise exception 'Invalid companion preferences' using errcode='22023';
  end if;
  perform public.save_companion(p_nickname,p_name,p_gender,p_avatar,p_aura,p_user_gender);
  update public.companion_settings set personality_tuner=p_personality_tuner,reduced_motion=p_reduced_motion where user_id=auth.uid();
end $$;

revoke all on function public.save_companion(text,text,text,text,text,text,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.save_companion(text,text,text,text,text,text,jsonb,boolean) to authenticated;

-- Export already includes the full settings row. Restore the new fields, accepting older backups.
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
  insert into public.messages(id,user_id,role,content,mood_tag,created_at,attachments)
    select case when exists(select 1 from public.messages d where d.id=t.id) then gen_random_uuid() else t.id end,uid,t.role,t.content,t.mood_tag,t.created_at,coalesce(t.attachments,'[]'::jsonb)
    from jsonb_populate_recordset(null::public.messages,p_data->'messages') t;
  return 'ok';
end $$;

commit;
