begin;

create function public.list_messages(
  p_before_at timestamptz default null,
  p_before_id uuid default null,
  p_limit int default 35
) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare
  caller uuid := auth.uid();
  page_size int := greatest(1, least(coalesce(p_limit, 35), 100));
  page_messages jsonb;
  has_more boolean;
begin
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'Both cursor fields are required' using errcode = '22023';
  end if;

  -- Separate the branches so the cursor stays an index range even for a generic plan.
  -- Both use messages_owner_timeline (user_id, created_at desc, id desc) from 001.
  with candidates as (
    (select m.id, m.role, m.content, m.mood_tag, m.created_at
     from public.messages m
     where p_before_at is null and m.user_id = caller
     order by m.created_at desc, m.id desc limit page_size + 1)
    union all
    (select m.id, m.role, m.content, m.mood_tag, m.created_at
     from public.messages m
     where p_before_at is not null and m.user_id = caller
       and (m.created_at, m.id) < (p_before_at, p_before_id)
     order by m.created_at desc, m.id desc limit page_size + 1)
  ), ranked as (
    select c, row_number() over (order by c.created_at desc, c.id desc) as rn
    from candidates c
  )
  select coalesce(jsonb_agg(to_jsonb(r.c) order by r.rn desc) filter (where r.rn <= page_size), '[]'::jsonb),
         count(*) > page_size
    into page_messages, has_more from ranked r;

  return jsonb_build_object('messages', page_messages, 'nextCursor', case when has_more then
    jsonb_build_object('created_at', page_messages->0->'created_at', 'id', page_messages->0->'id') end);
end;
$$;

revoke all on function public.list_messages(timestamptz, uuid, int) from public, anon, authenticated, service_role;
grant execute on function public.list_messages(timestamptz, uuid, int) to authenticated;

commit;
