begin;

create function public.valid_message_attachments(items jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare item jsonb; ext text; mime text; key text; item_id text; ids text[]:='{}';
begin
  if jsonb_typeof(items) is distinct from 'array' or pg_column_size(items)>8192 then return false; end if;
  if jsonb_array_length(items)>3 then return false; end if;
  for item in select value from jsonb_array_elements(items) loop
    if jsonb_typeof(item) is distinct from 'object' or not (item ?& array['id','name','mimeType','size','storagePath','url'])
      or (item - array['id','name','mimeType','size','storagePath','url'])<>'{}'::jsonb then return false; end if;
    if jsonb_typeof(item->'id')<>'string' or jsonb_typeof(item->'name')<>'string' or jsonb_typeof(item->'mimeType')<>'string'
      or jsonb_typeof(item->'storagePath')<>'string' or jsonb_typeof(item->'url')<>'string' or jsonb_typeof(item->'size')<>'number' then return false; end if;
    item_id:=item->>'id'; mime:=item->>'mimeType'; key:=item->>'storagePath'; ext:=split_part(split_part(key,'/',2),'.',2);
    if item_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' or item_id=any(ids)
      or char_length(btrim(item->>'name')) not between 1 and 180 or item->>'name' ~ '[[:cntrl:]/\\]'
      or item->>'size' !~ '^[1-9][0-9]{0,7}$' or (item->>'size')::numeric>10485760
      or key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f-]{36}\.[a-z0-9]{1,12}$'
      or split_part(key,'/',2)<>item_id||'.'||ext or item->>'url'<>'/api/uploads/'||key
      or not ((mime='image/png' and ext='png') or (mime='image/jpeg' and ext in ('jpg','jpeg'))
        or (mime='image/webp' and ext='webp') or (mime='application/pdf' and ext='pdf')
        or (mime in ('text/plain','text/markdown','text/csv','application/json') and ext not in ('png','jpg','jpeg','webp','pdf'))) then return false; end if;
    ids:=array_append(ids,item_id);
  end loop;
  return true;
end $$;
revoke all on function public.valid_message_attachments(jsonb) from public,anon;
grant execute on function public.valid_message_attachments(jsonb) to authenticated;

alter table public.messages add column attachments jsonb not null default '[]'::jsonb;
alter table public.messages drop constraint messages_content_check;
alter table public.messages add constraint messages_attachment_shape check(public.valid_message_attachments(attachments));
alter table public.messages add constraint messages_content_or_attachment check (
  char_length(btrim(content)) between 1 and 4000 or (role='user' and content='' and jsonb_array_length(attachments)>0));

-- Replace the previous overload so PostgREST can uniquely resolve calls with four arguments as before.
drop function public.begin_chat(uuid,text,text,uuid);
create function public.begin_chat(p_id uuid,p_mode text,p_content text,p_message_id uuid,p_attachments jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); latest public.messages%rowtype; msg public.messages%rowtype;
begin
  if uid is null or not exists(select 1 from public.user_profiles p where p.user_id=uid and p.onboarding_completed) then return jsonb_build_object('status','unauthorized'); end if;
  if p_id is null or p_mode is null or p_mode not in ('first_encounter','message','retry') or not public.valid_message_attachments(p_attachments) then return jsonb_build_object('status','invalid'); end if;
  if p_mode='message' then
    if p_message_id is null or p_content is null or char_length(btrim(p_content))>4000
      or (btrim(p_content)='' and (p_content<>'' or p_attachments='[]'::jsonb))
      or exists(select 1 from jsonb_array_elements(p_attachments) item where split_part(item->>'storagePath','/',1)<>uid::text) then return jsonb_build_object('status','invalid'); end if;
  elsif p_attachments<>'[]'::jsonb then return jsonb_build_object('status','invalid');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,82));
  if exists(select 1 from mared_private.chat_turns where user_id=uid and expires_at>now()) then return jsonb_build_object('status','busy'); end if;
  select * into latest from public.messages where user_id=uid order by created_at desc,id desc limit 1;
  if p_mode='first_encounter' then
    if latest.id is not null then return jsonb_build_object('status','not_empty'); end if;
  elsif p_mode='retry' then
    if latest.role is distinct from 'user' or (p_message_id is not null and latest.id<>p_message_id) then return jsonb_build_object('status','nothing_to_retry'); end if;
    msg:=latest;
  else
    insert into public.messages(id,user_id,role,content,attachments) values(p_message_id,uid,'user',p_content,p_attachments) on conflict(id) do nothing returning * into msg;
    if msg.id is null then
      if latest.id is distinct from p_message_id or latest.role is distinct from 'user' or latest.content is distinct from p_content then return jsonb_build_object('status','nothing_to_retry'); end if;
      msg:=latest;
    end if;
  end if;
  insert into mared_private.chat_turns(user_id,turn_id,expires_at) values(uid,p_id,now()+interval '75 seconds')
    on conflict(user_id) do update set turn_id=excluded.turn_id,expires_at=excluded.expires_at;
  return jsonb_build_object('status','ok','message',case when msg.id is not null then to_jsonb(msg)-'user_id' end);
end $$;
revoke all on function public.begin_chat(uuid,text,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.begin_chat(uuid,text,text,uuid,jsonb) to authenticated;

create index messages_attachment_lookup on public.messages using gin (attachments jsonb_path_ops) where attachments <> '[]'::jsonb;
create function public.get_message_upload(p_storage_path text) returns jsonb
language sql stable security invoker set search_path='' as $$
  select a.item from public.messages m cross join lateral jsonb_array_elements(m.attachments) a(item)
    where m.user_id=(select auth.uid()) and split_part(p_storage_path,'/',1)=(select auth.uid())::text
      and m.attachments<>'[]'::jsonb and m.attachments @> jsonb_build_array(jsonb_build_object('storagePath',p_storage_path))
      and a.item->>'storagePath'=p_storage_path limit 1;
$$;
revoke all on function public.get_message_upload(text) from public,anon,authenticated,service_role;
grant execute on function public.get_message_upload(text) to authenticated;

-- The local fixture does not expose Supabase Storage. The hosted bucket remains private.
do $$begin
  if to_regclass('storage.buckets') is not null and to_regclass('storage.objects') is not null then
    execute 'insert into storage.buckets(id,name,public,file_size_limit) values (''zilli-uploads'',''zilli-uploads'',false,10485760) on conflict(id) do nothing';
    execute 'create policy zilli_attachment_read on storage.objects for select to authenticated using (bucket_id=''zilli-uploads'' and (storage.foldername(name))[1]=(select auth.uid())::text)';
    execute 'create policy zilli_attachment_insert on storage.objects for insert to authenticated with check (bucket_id=''zilli-uploads'' and (storage.foldername(name))[1]=(select auth.uid())::text)';
    execute 'create policy zilli_attachment_delete on storage.objects for delete to authenticated using (bucket_id=''zilli-uploads'' and (storage.foldername(name))[1]=(select auth.uid())::text)';
  end if;
end$$;

commit;
