begin;
create function public.begin_chat(p_id uuid,p_mode text,p_content text,p_message_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid := auth.uid(); latest public.messages%rowtype; msg public.messages%rowtype;
begin
  if uid is null or not exists (select 1 from public.user_profiles where user_id=uid and onboarding_completed) then
    return jsonb_build_object('status','unauthorized');
  end if;
  if p_id is null or p_mode is null or p_mode not in ('first_encounter','message','retry') or
     (p_mode='message' and (p_message_id is null or p_content is null or char_length(btrim(p_content)) not between 1 and 4000)) then
    return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists (select 1 from mared_private.chat_turns where user_id=uid and expires_at>now()) then return jsonb_build_object('status','busy'); end if;
  select * into latest from public.messages where user_id=uid order by created_at desc,id desc limit 1;
  if p_mode='first_encounter' then
    if latest.id is not null then return jsonb_build_object('status','not_empty'); end if;
  elsif p_mode='retry' then
    if latest.role is distinct from 'user' or (p_message_id is not null and latest.id<>p_message_id) then
      return jsonb_build_object('status','nothing_to_retry');
    end if;
    msg:=latest;
  else
    insert into public.messages(id,user_id,role,content) values(p_message_id,uid,'user',p_content)
      on conflict(id) do nothing returning * into msg;
    if msg.id is null then
      if latest.id is distinct from p_message_id or latest.role is distinct from 'user' or latest.content is distinct from p_content then
        return jsonb_build_object('status','nothing_to_retry');
      end if;
      msg:=latest;
    end if;
  end if;
  insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,now()+interval '75 seconds')
    on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
  return jsonb_build_object('status','ok','message',case when msg.id is not null then to_jsonb(msg)-'user_id' end);
end $$;
revoke all on function public.begin_chat(uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.begin_chat(uuid,text,text,uuid) to authenticated;
commit;
