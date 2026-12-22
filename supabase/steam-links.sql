-- OpenWorld Steam account links. Run once on the same project as Supabase Auth.
-- The game never gets access to this table or these three server-only functions.
begin;

create table if not exists public.steam_account_links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  steam_id text not null unique check (steam_id ~ '^[0-9]{17}$'),
  linked_at timestamptz not null default now()
);
alter table public.steam_account_links enable row level security;
revoke all on table public.steam_account_links from public, anon, authenticated, service_role;

create or replace function public.steam_link_status(p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select from public.steam_account_links where user_id = p_user_id);
$$;

-- Only after validating the user's bearer token with Supabase and ticket with Valve.
-- The two unique constraints are the authority even when two servers race.
create or replace function public.steam_link_account(p_user_id uuid, p_steam_id text)
returns text language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from auth.users u
    where u.id = p_user_id and u.email_confirmed_at is not null and not u.is_anonymous
      and u.email is not null and u.email not ilike '%@steam.openworld.invalid'
      and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now())
    for share;
  if not found then return 'unavailable'; end if;

  insert into public.steam_account_links(user_id, steam_id)
    values (p_user_id, p_steam_id) on conflict do nothing;
  if exists (select from public.steam_account_links
             where user_id = p_user_id and steam_id = p_steam_id)
    then return 'linked';
  end if;
  return 'conflict';
end;
$$;

-- Resolve the current confirmed address at sign-in. Do not keep a copy of it.
create or replace function public.steam_link_owner(p_steam_id text)
returns table (account_id uuid, account_email text, pending_code boolean)
language sql stable security definer set search_path = '' as $$
  -- Both password recovery and email login use the same one-time code. Return
  -- only a flag so Steam can leave outstanding codes alone. The database never
  -- sends any token to this service. Use a window >= the configured OTP lifetime.
  select u.id, u.email::text,
         coalesce(u.recovery_token, '') <> '' and
           (u.recovery_sent_at is null or u.recovery_sent_at > now() - interval '24 hours')
    from public.steam_account_links l join auth.users u on u.id = l.user_id
    where l.steam_id = p_steam_id and u.email_confirmed_at is not null and not u.is_anonymous
      and u.email is not null and u.email not ilike '%@steam.openworld.invalid'
      and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now());
$$;

revoke all on function public.steam_link_status(uuid), public.steam_link_account(uuid,text),
  public.steam_link_owner(text) from public, anon, authenticated, service_role;
grant execute on function public.steam_link_status(uuid), public.steam_link_account(uuid,text),
  public.steam_link_owner(text) to service_role;

commit;
