begin;

-- One explicitly enabled browser per account. Endpoint/key material is never returned to app roles.
create table public.push_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  id uuid not null unique default gen_random_uuid(),
  endpoint text not null unique check (length(endpoint) <= 2000 and endpoint ~
    '^https://(fcm\.googleapis\.com/fcm/send/[a-zA-Z0-9_:-]+|(updates\.)?push\.services\.mozilla\.com/wpush/v[12]/[a-zA-Z0-9_-]+|([a-z0-9-]+\.)?push\.apple\.com/[a-zA-Z0-9_/-]+|[a-z0-9-]+\.notify\.windows\.com/\?token=[a-zA-Z0-9_.~%+/-]+={0,2})$'),
  p256dh text not null check (p256dh ~ '^B[a-zA-Z0-9_-]{86}$'),
  auth text not null check (auth ~ '^[a-zA-Z0-9_-]{22}$'),
  created_at timestamptz not null default clock_timestamp()
);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from public, anon, authenticated, service_role;
create policy push_subscription_owner on public.push_subscriptions for select to authenticated
  using (user_id = (select auth.uid()));
grant select (user_id) on public.push_subscriptions to authenticated;

-- This rolling ledger survives browser replacement/opt-out so neither can reset cooldown.
create table mared_private.pulse_deliveries (
  user_id uuid primary key references auth.users(id) on delete cascade,
  subscription_id uuid not null,
  claim_id uuid not null unique,
  claimed_at timestamptz not null,
  state text not null check (state in ('claimed','sending','sent','expired','failed','skipped'))
);
alter table mared_private.pulse_deliveries enable row level security;
revoke all on mared_private.pulse_deliveries from public, anon, authenticated, service_role;
create index pulse_user_activity on public.messages(user_id, created_at desc) where role='user';

create function public.pulse_status() returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.push_subscriptions s where s.user_id=auth.uid());
$$;

create function public.pulse_subscribe(p_endpoint text,p_p256dh text,p_auth text) returns boolean
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner();
begin
  insert into public.push_subscriptions as s(user_id,endpoint,p256dh,auth)
    values(uid,p_endpoint,p_p256dh,p_auth)
    on conflict(user_id) do update set id=gen_random_uuid(), endpoint=excluded.endpoint,
      p256dh=excluded.p256dh, auth=excluded.auth, created_at=clock_timestamp()
    where (s.endpoint,s.p256dh,s.auth) is distinct from (excluded.endpoint,excluded.p256dh,excluded.auth);
  return true;
exception
  when unique_violation then return false;
  when check_violation or not_null_violation then raise exception 'Invalid push subscription' using errcode='22023';
end $$;

create function public.pulse_unsubscribe() returns boolean
language plpgsql security definer set search_path='' as $$
declare uid uuid := mared_private.memory_owner();
begin
  delete from public.push_subscriptions s where s.user_id=uid;
  return true;
end $$;

create function mared_private.pulse_idle(uid uuid, at_time timestamptz) returns boolean
language sql stable set search_path='' as $$
  select coalesce((select m.created_at <= at_time - interval '48 hours'
    from public.messages m where m.user_id=uid and m.role='user'
    order by m.created_at desc limit 1),false)
    and not exists(select 1 from mared_private.chat_turns c where c.user_id=uid and c.expires_at>at_time);
$$;

create function public.pulse_candidates() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(x.user_id order by x.previous nulls first,x.created_at,x.user_id),'[]'::jsonb)
  from (
    select s.user_id,s.created_at,d.claimed_at previous from public.push_subscriptions s
    join public.user_profiles p on p.user_id=s.user_id and p.onboarding_completed
    left join mared_private.pulse_deliveries d on d.user_id=s.user_id
    where (d.claimed_at is null or d.claimed_at <= statement_timestamp() - interval '72 hours')
      and mared_private.pulse_idle(s.user_id,statement_timestamp())
    order by d.claimed_at nulls first,s.created_at,s.user_id limit 20
  ) x;
$$;

create function public.pulse_claim(p_user_id uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare sub_id uuid; attempt uuid; at_time timestamptz;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,82));
  at_time := clock_timestamp();
  select s.id into sub_id from public.push_subscriptions s
    join public.user_profiles p on p.user_id=s.user_id and p.onboarding_completed
    where s.user_id=p_user_id;
  if sub_id is null or not mared_private.pulse_idle(p_user_id,at_time) then return null; end if;
  insert into mared_private.pulse_deliveries as d(user_id,subscription_id,claim_id,claimed_at,state)
    values(p_user_id,sub_id,gen_random_uuid(),at_time,'claimed')
    on conflict(user_id) do update set subscription_id=excluded.subscription_id,
      claim_id=excluded.claim_id,claimed_at=excluded.claimed_at,state='claimed'
    where d.claimed_at <= at_time - interval '72 hours'
    returning claim_id into attempt;
  return attempt;
end $$;

-- A claim is spendable once, for its current owner's still-active subscription only.
-- Interrupted/ambiguous attempts are not retried in the same cooldown window.
create function public.pulse_target(p_user_id uuid,p_claim_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare target jsonb; at_time timestamptz;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,82));
  at_time := clock_timestamp();
  if not mared_private.pulse_idle(p_user_id,at_time) then return null; end if;
  update mared_private.pulse_deliveries d set state='sending'
    from public.push_subscriptions s,public.user_profiles p
    where d.user_id=p_user_id and d.claim_id=p_claim_id and d.state='claimed'
      and d.claimed_at > at_time - interval '60 seconds'
      and s.user_id=d.user_id and s.id=d.subscription_id and p.user_id=d.user_id and p.onboarding_completed
    returning jsonb_build_object('endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth,'language',p.preferred_language) into target;
  return target;
end $$;

create function public.pulse_finish(p_user_id uuid,p_claim_id uuid,p_result text) returns boolean
language plpgsql security definer set search_path='' as $$
declare expired_id uuid;
begin
  if p_result is null or p_result not in ('sent','expired','failed','skipped') then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,82));
  update mared_private.pulse_deliveries d set state=p_result
    where d.user_id=p_user_id and d.claim_id=p_claim_id
      and (d.state='sending' or (d.state='claimed' and p_result='skipped'))
    returning d.subscription_id into expired_id;
  if not found then return false; end if;
  if p_result='expired' then
    delete from public.push_subscriptions s where s.user_id=p_user_id and s.id=expired_id;
  end if;
  return true;
end $$;

revoke all on function mared_private.pulse_idle(uuid,timestamptz) from public,anon,authenticated,service_role;
revoke all on function public.pulse_status(),public.pulse_subscribe(text,text,text),public.pulse_unsubscribe()
  from public,anon,authenticated,service_role;
grant execute on function public.pulse_status(),public.pulse_subscribe(text,text,text),public.pulse_unsubscribe() to authenticated;
revoke all on function public.pulse_candidates(),public.pulse_claim(uuid),public.pulse_target(uuid,uuid),public.pulse_finish(uuid,uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function public.pulse_candidates(),public.pulse_claim(uuid),public.pulse_target(uuid,uuid),public.pulse_finish(uuid,uuid,text) to service_role;

commit;
