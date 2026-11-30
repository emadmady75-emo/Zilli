begin;

alter table public.user_profiles add column if not exists user_gender text not null default 'male'
  check (user_gender in ('male','female'));

-- Preserve previous RPC signatures for existing clients; new writes are atomic.
create function public.complete_onboarding(p_nickname text,p_name text,p_gender text,p_avatar text,p_aura text,p_language text,p_theme text,p_pin text,p_user_gender text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_user_gender is null or p_user_gender not in ('male','female') then
    raise exception 'Invalid user gender' using errcode='22023';
  end if;
  perform public.complete_onboarding(p_nickname,p_name,p_gender,p_avatar,p_aura,p_language,p_theme,p_pin);
  update public.user_profiles set user_gender=p_user_gender where user_id=auth.uid();
end $$;

create function public.save_companion(p_nickname text,p_name text,p_gender text,p_avatar text,p_aura text,p_user_gender text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if p_user_gender is null or p_user_gender not in ('male','female') then
    raise exception 'Invalid user gender' using errcode='22023';
  end if;
  perform public.save_companion(p_nickname,p_name,p_gender,p_avatar,p_aura);
  update public.user_profiles set user_gender=p_user_gender where user_id=auth.uid();
end $$;

revoke all on function public.complete_onboarding(text,text,text,text,text,text,text,text,text),
  public.save_companion(text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.complete_onboarding(text,text,text,text,text,text,text,text,text),
  public.save_companion(text,text,text,text,text,text) to authenticated;
commit;
