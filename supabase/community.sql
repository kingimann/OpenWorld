-- OpenWorld community creations: things players make in Create mode (prefabs,
-- models, UI screens, scripts, world areas and whole-world server templates)
-- published to the community browser, with likes, downloads, reports and
-- staff moderation.
-- Safe to run again: everything is "if not exists" / "create or replace".
-- Run it after friends.sql (it reads profiles.role and bans).
--
-- Who touches what:
--   * The game server (Server/hub.js) calls the hub_* functions with the secret
--     key (service_role) after checking the player's sign-in, the size limits
--     and the per-player rate limits. Players can't call them directly.
--   * Row-level security still guards the tables: signed-in players and
--     anonymous visitors may read the public listing of live creations (never
--     the payload, which only hub_get hands out so downloads are counted),
--     players see their own likes and reports, and nothing can be written
--     except through the functions below.
--   * The functions repeat the important limits (counts per hour and day,
--     sizes, ranks) so a bug in the server can't get past them.
--
-- kind: prefab, model, ui, script, area (part of a world) or template (a whole
-- world plus its server settings, used to host a new server).
-- state: live (listed), hidden (staff or too many reports; the owner and
-- staff still see it) or removed (kept for the log, shown to nobody).

create table if not exists public.creations (
  id text primary key check (id ~ '^c[0-9a-f]{12}$'),
  owner uuid not null references public.profiles (id) on delete cascade,
  owner_name text not null default '' check (char_length(owner_name) <= 40),
  kind text not null check (kind in ('prefab', 'model', 'ui', 'script', 'area', 'template')),
  title text not null check (char_length(title) between 3 and 48),
  description text not null default '' check (char_length(description) <= 600),
  tags text[] not null default '{}' check (cardinality(tags) <= 6),
  payload text not null check (octet_length(payload) <= 524288),
  thumb text not null default '' check (octet_length(thumb) <= 98304),
  size int not null default 0,
  meta jsonb not null default '{}'::jsonb check (octet_length(meta::text) <= 2048),
  likes int not null default 0,
  downloads int not null default 0,
  reports int not null default 0,          -- open reports
  version int not null default 1,
  state text not null default 'live' check (state in ('live', 'hidden', 'removed')),
  state_reason text not null default '' check (char_length(state_reason) <= 200),
  state_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists creations_live on public.creations (state, created_at desc);
create index if not exists creations_owner on public.creations (owner, created_at desc);
create index if not exists creations_kind on public.creations (kind, state);
create index if not exists creations_tags on public.creations using gin (tags);

create table if not exists public.creation_likes (
  creation_id text not null references public.creations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (creation_id, user_id)
);
create index if not exists creation_likes_user on public.creation_likes (user_id);

-- One row per player per creation, so a download counts once per player.
create table if not exists public.creation_downloads (
  creation_id text not null references public.creations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (creation_id, user_id)
);

create table if not exists public.creation_reports (
  id bigserial primary key,
  creation_id text not null references public.creations (id) on delete cascade,
  reporter uuid not null references public.profiles (id) on delete cascade,
  reason text not null check (reason in ('offensive', 'spam', 'broken', 'stolen', 'other')),
  detail text not null default '' check (char_length(detail) <= 300),
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolved_by uuid,
  resolution text not null default '',
  created_at timestamptz not null default now(),
  unique (creation_id, reporter)
);
create index if not exists creation_reports_open on public.creation_reports (status, created_at);
create index if not exists creation_reports_reporter on public.creation_reports (reporter, created_at);

-- What staff did, newest first.
create table if not exists public.creation_log (
  id bigserial primary key,
  creation_id text not null,
  actor uuid,
  action text not null,
  note text not null default '',
  created_at timestamptz not null default now()
);

-- ---------------- Row-level security ----------------

alter table public.creations enable row level security;
alter table public.creation_likes enable row level security;
alter table public.creation_downloads enable row level security;
alter table public.creation_reports enable row level security;
alter table public.creation_log enable row level security;
revoke all on public.creations, public.creation_likes, public.creation_downloads, public.creation_reports, public.creation_log from anon, authenticated;

-- The listing, without the payload. Live creations for everyone; your own in any state but removed.
grant select (id, owner, owner_name, kind, title, description, tags, size, meta, likes, downloads, version, state, created_at, updated_at)
  on public.creations to anon, authenticated;
drop policy if exists creations_read on public.creations;
create policy creations_read on public.creations for select to anon, authenticated
  using (state = 'live' or (state = 'hidden' and owner = auth.uid()));

grant select on public.creation_likes to authenticated;
drop policy if exists creation_likes_own on public.creation_likes;
create policy creation_likes_own on public.creation_likes for select to authenticated using (user_id = auth.uid());

grant select (id, creation_id, reason, detail, status, created_at) on public.creation_reports to authenticated;
drop policy if exists creation_reports_own on public.creation_reports;
create policy creation_reports_own on public.creation_reports for select to authenticated using (reporter = auth.uid());
-- creation_downloads and creation_log: no policies, only the functions below read them.

-- ---------------- Helpers ----------------

create or replace function public.hub_rank(p_user uuid)
returns int language sql stable security definer set search_path = '' as $$
  select case (select p.role from public.profiles p where p.id = p_user)
    when 'owner' then 3 when 'admin' then 2 when 'moderator' then 1 else 0 end;
$$;

create or replace function public.hub_banned(p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.bans b where b.user_id = p_user and (b.until is null or b.until > now()));
$$;

-- Lower-case tags of 2 to 16 letters, digits or dashes; at most 6, no repeats.
create or replace function public.hub_tags(p_tags text[])
returns text[] language sql immutable set search_path = '' as $$
  select coalesce(array_agg(t order by first), '{}') from (
    select t, min(n) as first from (
      select lower(regexp_replace(x, '[^A-Za-z0-9-]', '', 'g')) as t, n
      from unnest(coalesce(p_tags, '{}')) with ordinality as u(x, n)
    ) a where char_length(t) between 2 and 16 group by t order by min(n) limit 6
  ) b;
$$;

-- ---------------- Publishing ----------------

-- Publishes a creation, or a new version of one of your own (p_replace).
-- Returns the id. Limits: 10 per hour, 30 per day, 200 live or hidden at once.
create or replace function public.hub_publish(p_user uuid, p_name text, p_kind text, p_title text, p_description text, p_tags text[],
                                              p_payload text, p_thumb text, p_meta jsonb, p_replace text default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  new_id text;
  recent int;
begin
  if p_user is null then raise exception 'Sign in to publish.'; end if;
  if public.hub_banned(p_user) then raise exception 'Banned players can''t publish.'; end if;
  if p_kind not in ('prefab', 'model', 'ui', 'script', 'area', 'template') then raise exception 'Unknown kind.'; end if;
  if char_length(coalesce(trim(p_title), '')) not between 3 and 48 then raise exception 'Titles need 3 to 48 characters.'; end if;
  if octet_length(coalesce(p_payload, '')) not between 2 and 524288 then raise exception 'That creation is too big to publish (512 KB at most).'; end if;
  if octet_length(coalesce(p_thumb, '')) > 98304 then raise exception 'The picture is too big.'; end if;

  select count(*) into recent from public.creations where owner = p_user and created_at > now() - interval '1 hour';
  if recent >= 10 then raise exception 'You can publish 10 creations an hour. Try again later.'; end if;
  select count(*) into recent from public.creations where owner = p_user and created_at > now() - interval '1 day';
  if recent >= 30 then raise exception 'You can publish 30 creations a day. Try again tomorrow.'; end if;

  if p_replace is not null then
    update public.creations set
      kind = p_kind, title = trim(p_title), description = left(coalesce(p_description, ''), 600), tags = public.hub_tags(p_tags),
      payload = p_payload, thumb = coalesce(p_thumb, ''), size = octet_length(p_payload), meta = coalesce(p_meta, '{}'::jsonb),
      owner_name = left(coalesce(p_name, ''), 40), version = version + 1, updated_at = now()
    where id = p_replace and owner = p_user and state <> 'removed'
    returning id into new_id;
    if new_id is null then raise exception 'That creation isn''t yours, or it was removed.'; end if;
    return new_id;
  end if;

  select count(*) into recent from public.creations where owner = p_user and state <> 'removed';
  if recent >= 200 then raise exception 'You can have 200 creations published. Delete an old one first.'; end if;

  new_id := 'c' || substr(md5(gen_random_uuid()::text), 1, 12);
  insert into public.creations (id, owner, owner_name, kind, title, description, tags, payload, thumb, size, meta)
  values (new_id, p_user, left(coalesce(p_name, ''), 40), p_kind, trim(p_title), left(coalesce(p_description, ''), 600), public.hub_tags(p_tags),
          p_payload, coalesce(p_thumb, ''), octet_length(p_payload), coalesce(p_meta, '{}'::jsonb));
  return new_id;
end;
$$;

-- The owner takes a creation down for good.
create or replace function public.hub_delete(p_user uuid, p_id text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  delete from public.creations where id = p_id and owner = p_user;
  return found;
end;
$$;

-- ---------------- Browsing ----------------

-- One page of the browser. p_scope: 'live' (everyone), 'mine' (yours, any
-- state but removed), 'hidden' (staff: hidden ones). p_sort: new, top
-- (likes), downloads. Search matches the title, the maker's name and tags.
create or replace function public.hub_list(p_user uuid, p_scope text, p_query text, p_kind text, p_tag text, p_sort text, p_offset int, p_limit int)
returns table (id text, owner uuid, owner_name text, kind text, title text, description text, tags text[], size int, meta jsonb,
               likes int, downloads int, reports int, version int, state text, state_reason text, created_at timestamptz, updated_at timestamptz,
               has_thumb boolean, liked boolean, total bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  q text := nullif(trim(coalesce(p_query, '')), '');
  pattern text;
  staff boolean := p_user is not null and public.hub_rank(p_user) >= 1;
begin
  if q is not null then pattern := '%' || replace(replace(replace(left(q, 40), '\', '\\'), '%', '\%'), '_', '\_') || '%'; end if;
  return query
  select c.id, c.owner, c.owner_name, c.kind, c.title, c.description, c.tags, c.size, c.meta,
         c.likes, c.downloads, case when staff or c.owner = p_user then c.reports else 0 end, c.version, c.state,
         case when staff or c.owner = p_user then c.state_reason else '' end, c.created_at, c.updated_at,
         c.thumb <> '', exists (select 1 from public.creation_likes l where l.creation_id = c.id and l.user_id = p_user),
         count(*) over ()
  from public.creations c
  where case coalesce(p_scope, 'live')
          when 'mine' then c.owner = p_user and c.state <> 'removed'
          when 'hidden' then staff and c.state = 'hidden'
          else c.state = 'live' end
    and (p_kind is null or p_kind = '' or c.kind = p_kind)
    and (p_tag is null or p_tag = '' or lower(p_tag) = any (c.tags))
    and (pattern is null or c.title ilike pattern or c.owner_name ilike pattern or lower(q) = any (c.tags))
  order by case when p_sort = 'top' then c.likes when p_sort = 'downloads' then c.downloads else 0 end desc, c.created_at desc
  offset greatest(0, coalesce(p_offset, 0)) limit least(48, greatest(1, coalesce(p_limit, 24)));
end;
$$;

-- The whole creation for importing. Counts one download per signed-in player.
-- Live ones for everyone (p_user may be null for guests); hidden ones only for
-- the owner and staff.
create or replace function public.hub_get(p_user uuid, p_id text)
returns table (id text, owner uuid, owner_name text, kind text, title text, payload text, meta jsonb, version int, state text, downloads int)
language plpgsql security definer set search_path = '' as $$
declare
  c public.creations;
  n int;
begin
  select * into c from public.creations x where x.id = p_id;
  if c.id is null or c.state = 'removed' then return; end if;
  n := c.downloads;
  if c.state <> 'live' and (p_user is null or (c.owner <> p_user and public.hub_rank(p_user) < 1)) then return; end if;
  if p_user is not null and c.owner <> p_user then
    insert into public.creation_downloads (creation_id, user_id) values (c.id, p_user) on conflict do nothing;
    if found then update public.creations x set downloads = x.downloads + 1 where x.id = c.id returning x.downloads into n; end if;
  end if;
  return query select c.id, c.owner, c.owner_name, c.kind, c.title, c.payload, c.meta, c.version, c.state, n;
end;
$$;

create or replace function public.hub_thumb(p_user uuid, p_id text)
returns text language sql stable security definer set search_path = '' as $$
  select c.thumb from public.creations c
  where c.id = p_id and (c.state = 'live' or (c.state = 'hidden' and p_user is not null and (c.owner = p_user or public.hub_rank(p_user) >= 1)));
$$;

-- ---------------- Likes and reports ----------------

create or replace function public.hub_like(p_user uuid, p_id text, p_on boolean)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_user is null then raise exception 'Sign in to like creations.'; end if;
  if not exists (select 1 from public.creations c where c.id = p_id and c.state = 'live') then raise exception 'That creation isn''t available.'; end if;
  if p_on then
    insert into public.creation_likes (creation_id, user_id) values (p_id, p_user) on conflict do nothing;
    if found then update public.creations set likes = likes + 1 where id = p_id; end if;
  else
    delete from public.creation_likes where creation_id = p_id and user_id = p_user;
    if found then update public.creations set likes = greatest(0, likes - 1) where id = p_id; end if;
  end if;
  select likes into n from public.creations where id = p_id;
  return n;
end;
$$;

-- One report per player per creation, 20 reports an hour. Five open reports
-- hide the creation until staff look at it.
create or replace function public.hub_report(p_user uuid, p_id text, p_reason text, p_detail text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  c public.creations;
  recent int;
begin
  if p_user is null then raise exception 'Sign in to report creations.'; end if;
  select * into c from public.creations where id = p_id;
  if c.id is null or c.state = 'removed' then raise exception 'That creation isn''t available.'; end if;
  if c.owner = p_user then raise exception 'You can''t report your own creation.'; end if;
  select count(*) into recent from public.creation_reports where reporter = p_user and created_at > now() - interval '1 hour';
  if recent >= 20 then raise exception 'You''ve sent a lot of reports. Try again later.'; end if;
  insert into public.creation_reports (creation_id, reporter, reason, detail)
  values (p_id, p_user, case when p_reason in ('offensive', 'spam', 'broken', 'stolen') then p_reason else 'other' end, left(coalesce(p_detail, ''), 300))
  on conflict (creation_id, reporter) do nothing;
  if not found then return 'already'; end if;
  update public.creations set reports = reports + 1 where id = p_id returning * into c;
  if c.state = 'live' and c.reports >= 5 then
    update public.creations set state = 'hidden', state_reason = 'Hidden after several reports, waiting for staff.', state_by = null where id = p_id;
    insert into public.creation_log (creation_id, actor, action, note) values (p_id, null, 'auto-hide', c.reports || ' open reports');
    return 'hidden';
  end if;
  return 'sent';
end;
$$;

-- ---------------- Moderation ----------------

-- Creations with open reports, most reported first (staff only).
create or replace function public.hub_reports(p_user uuid)
returns table (id text, title text, kind text, owner_name text, state text, open_reports bigint, reasons text, details text, latest timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.hub_rank(p_user) < 1 then raise exception 'Only staff can see reports.'; end if;
  return query
  select c.id, c.title, c.kind, c.owner_name, c.state, count(r.id),
         string_agg(distinct r.reason, ', '), left(string_agg(nullif(r.detail, ''), ' | '), 600), max(r.created_at)
  from public.creation_reports r join public.creations c on c.id = r.creation_id
  where r.status = 'open' and c.state <> 'removed'
  group by c.id order by count(r.id) desc, max(r.created_at) desc limit 100;
end;
$$;

-- p_action: hide, show (also clears open reports), dismiss (clears open
-- reports, state unchanged), remove (admins: shown to nobody, kept for the log).
-- Staff can't act on creations by someone of the same or higher rank, except owners.
create or replace function public.hub_moderate(p_user uuid, p_id text, p_action text, p_note text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  me int := public.hub_rank(p_user);
  c public.creations;
begin
  if me < 1 then raise exception 'Only staff can moderate creations.'; end if;
  select * into c from public.creations where id = p_id;
  if c.id is null then raise exception 'That creation doesn''t exist.'; end if;
  if c.owner <> p_user and me < 3 and public.hub_rank(c.owner) >= me then raise exception 'That creation''s maker has the same or a higher role than you.'; end if;
  if p_action = 'remove' and me < 2 then raise exception 'Only admins can remove creations.'; end if;
  case p_action
    when 'hide' then update public.creations set state = 'hidden', state_reason = left(coalesce(nullif(p_note, ''), 'Hidden by staff.'), 200), state_by = p_user where id = p_id;
    when 'show' then update public.creations set state = 'live', state_reason = '', state_by = p_user, reports = 0 where id = p_id;
    when 'remove' then update public.creations set state = 'removed', state_reason = left(coalesce(nullif(p_note, ''), 'Removed by staff.'), 200), state_by = p_user where id = p_id;
    when 'dismiss' then update public.creations set reports = 0 where id = p_id;
    else raise exception 'Unknown action.';
  end case;
  if p_action <> 'hide' then
    update public.creation_reports set status = 'resolved', resolved_by = p_user, resolution = p_action where creation_id = p_id and status = 'open';
  end if;
  insert into public.creation_log (creation_id, actor, action, note) values (p_id, p_user, p_action, left(coalesce(p_note, ''), 200));
  return p_action;
end;
$$;

-- ---------------- Grants ----------------

do $$
declare f text;
begin
  foreach f in array array[
    'public.hub_rank(uuid)', 'public.hub_banned(uuid)',
    'public.hub_publish(uuid, text, text, text, text, text[], text, text, jsonb, text)', 'public.hub_delete(uuid, text)',
    'public.hub_list(uuid, text, text, text, text, text, int, int)', 'public.hub_get(uuid, text)', 'public.hub_thumb(uuid, text)',
    'public.hub_like(uuid, text, boolean)', 'public.hub_report(uuid, text, text, text)',
    'public.hub_reports(uuid)', 'public.hub_moderate(uuid, text, text, text)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
