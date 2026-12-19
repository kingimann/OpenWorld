-- OpenWorld player assets: the Project window of Create mode (folders, 3D
-- models, UI designs, scripts, prefabs and imported sounds), kept with the player's account so
-- they follow the player to every server, player-hosted ones included.
-- Safe to run again: everything is "if not exists" / "create or replace".
-- Independent of the other scripts (run it in any order).
--
-- The game calls these functions directly with the player's own sign-in
-- (Assets/Studio/Project/ProjectSync.cs). Nobody can read the table itself;
-- each function only ever sees the caller's rows (auth.uid()). Guests
-- (anonymous sign-in) can't save.
--
-- Each asset: id "a" + 12 hex, kind, name, folder path, data (JSON or model
-- text, at most 512 KB), updated (unix ms set by the game; the newest change
-- wins) and deleted (a tombstone, so a delete reaches the player's other
-- computers). Limits: 1000 live assets and 32 MB per player.

create table if not exists public.player_assets (
  owner uuid not null references auth.users (id) on delete cascade,
  id text not null check (id ~ '^a[0-9a-f]{12}$'),
  kind text not null,
  name text not null default '' check (char_length(name) <= 48),
  folder text not null default '' check (char_length(folder) <= 200),
  data text not null default '' check (octet_length(data) <= 524288),
  updated bigint not null default 0,
  deleted boolean not null default false,
  saved_at timestamptz not null default now(),
  primary key (owner, id)
);

-- Kinds (kept as a named constraint so new kinds can be added by running this again).
alter table public.player_assets drop constraint if exists player_assets_kind_check;
alter table public.player_assets add constraint player_assets_kind_check
  check (kind in ('folder', 'model', 'ui', 'script', 'prefab', 'sound'));

alter table public.player_assets enable row level security;
revoke all on table public.player_assets from anon, authenticated;

-- Everything the caller has (without the data), tombstones included.
create or replace function public.list_assets()
returns table (id text, kind text, name text, folder text, updated bigint, deleted boolean, size integer)
language sql stable security definer set search_path = public as $$
  select a.id, a.kind, a.name, a.folder, a.updated, a.deleted, octet_length(a.data)
  from public.player_assets a
  where a.owner = auth.uid();
$$;

-- Up to 10 assets with their data.
create or replace function public.get_assets(p_ids text[])
returns table (id text, kind text, name text, folder text, data text, updated bigint, deleted boolean)
language sql stable security definer set search_path = public as $$
  select a.id, a.kind, a.name, a.folder, a.data, a.updated, a.deleted
  from public.player_assets a
  where a.owner = auth.uid() and a.id = any (p_ids[1:10]);
$$;

-- Adds or replaces one asset when it is newer than what the account has.
-- Returns the account's `updated` for that asset afterwards (larger than
-- p_updated when a newer change was already there).
create or replace function public.put_asset(p_id text, p_kind text, p_name text, p_folder text, p_data text,
                                            p_updated bigint, p_deleted boolean default false)
returns bigint
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  live integer;
  bytes bigint;
  kept bigint;
begin
  if me is null then raise exception 'sign in first'; end if;
  if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then raise exception 'guests cannot save assets'; end if;
  if p_updated is null or p_updated < 0 then raise exception 'bad time'; end if;
  if p_deleted then p_data := ''; end if;
  if not p_deleted then
    select count(*), coalesce(sum(octet_length(a.data)), 0) into live, bytes
    from public.player_assets a where a.owner = me and not a.deleted and a.id <> p_id;
    if live >= 1000 then raise exception 'too many assets'; end if;
    if bytes + octet_length(coalesce(p_data, '')) > 33554432 then raise exception 'no room'; end if;
  end if;
  insert into public.player_assets as a (owner, id, kind, name, folder, data, updated, deleted, saved_at)
  values (me, p_id, p_kind, coalesce(p_name, ''), coalesce(p_folder, ''), coalesce(p_data, ''), p_updated, coalesce(p_deleted, false), now())
  on conflict (owner, id) do update
    set kind = excluded.kind, name = excluded.name, folder = excluded.folder, data = excluded.data,
        updated = excluded.updated, deleted = excluded.deleted, saved_at = now()
    where a.updated < excluded.updated;
  -- Tombstones older than 180 days have reached every computer that matters.
  delete from public.player_assets a where a.owner = me and a.deleted and a.saved_at < now() - interval '180 days';
  select a.updated into kept from public.player_assets a where a.owner = me and a.id = p_id;
  return coalesce(kept, p_updated);
end;
$$;

revoke all on function public.list_assets() from public, anon;
revoke all on function public.get_assets(text[]) from public, anon;
revoke all on function public.put_asset(text, text, text, text, text, bigint, boolean) from public, anon;
grant execute on function public.list_assets() to authenticated;
grant execute on function public.get_assets(text[]) to authenticated;
grant execute on function public.put_asset(text, text, text, text, text, bigint, boolean) to authenticated;
