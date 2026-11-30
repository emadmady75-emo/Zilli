begin;

create table public.pulse_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  hook_type text not null check (hook_type in ('curiosity_gap','bold_observation','instant_value')),
  message text not null,
  sent_at timestamptz not null default clock_timestamp(),
  message_id uuid not null unique references public.messages(id) on delete cascade,
  is_test boolean not null
);
create index pulse_logs_owner_recent on public.pulse_logs(user_id,sent_at desc);
alter table public.pulse_logs enable row level security;
revoke all on public.pulse_logs from public,anon,authenticated,service_role;
grant select on public.pulse_logs to authenticated;
create policy pulse_log_owner on public.pulse_logs for select to authenticated using (user_id=(select auth.uid()));

create function mared_private.record_pulse(uid uuid, is_manual boolean) returns jsonb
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
      select * into msg from public.messages m where m.id=previous and m.user_id=uid;
      return jsonb_build_object('kind',kind,'message',to_jsonb(msg)-'user_id','created',false);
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

create function public.pulse_test() returns jsonb
language sql security definer set search_path='' as $$
  select mared_private.record_pulse(mared_private.memory_owner(),true);
$$;

-- The existing claimed -> sending transition is atomic and only possible once per claim.
create function mared_private.pulse_on_send() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if mared_private.record_pulse(new.user_id,false) is null then
    return null;
  end if;
  return new;
end $$;
create trigger pulse_store_hook before update of state on mared_private.pulse_deliveries
  for each row when (old.state='claimed' and new.state='sending') execute function mared_private.pulse_on_send();

revoke all on function mared_private.record_pulse(uuid,boolean),mared_private.pulse_on_send(),public.pulse_test() from public,anon,authenticated,service_role;
grant execute on function public.pulse_test() to authenticated;

commit;
