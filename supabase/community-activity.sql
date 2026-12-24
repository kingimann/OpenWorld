-- Additional data for the OpenWorld Community page. No direct client table access.
create schema ow_catalog;
revoke all on schema ow_catalog from public;
grant usage on schema ow_catalog to anon, authenticated, service_role;
create table ow_catalog.comments(
 id uuid primary key default gen_random_uuid(),
 creation text not null references public.creations(id) on delete cascade,
 author uuid not null references public.profiles(id) on delete cascade,
 body text not null check(char_length(body) between 1 and 320),
 posted timestamptz not null default now());
create index on ow_catalog.comments(creation,posted desc);
create index on ow_catalog.comments(author,posted desc);
create table ow_catalog.releases(
 creation text references public.creations(id) on delete cascade,
 version int, title text not null, summary text not null, published timestamptz not null,
 primary key(creation,version));
create table ow_catalog.plays(
 creation text primary key references public.creations(id) on delete cascade,
 total bigint not null default 0);
alter table ow_catalog.comments enable row level security;
alter table ow_catalog.releases enable row level security;
alter table ow_catalog.plays enable row level security;
revoke all on all tables in schema ow_catalog from public,anon,authenticated;
create function ow_catalog.version_added() returns trigger language plpgsql security invoker set search_path='' as $$
begin
 insert into ow_catalog.releases values(new.id,new.version,new.title,new.description,new.updated_at) on conflict do nothing;
 return new;
end $$;
revoke all on function ow_catalog.version_added() from public,anon,authenticated;
create trigger ow_creation_version after insert or update of version on public.creations
 for each row execute function ow_catalog.version_added();
insert into ow_catalog.releases select id,version,title,description,updated_at from public.creations where state='live' on conflict do nothing;

-- The public RPCs are invokers. Only the game server can act on a player's behalf.
create function ow_catalog.activity(p_user uuid,p_op text,p_ids text[],p_body text,p_page int)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid(); target text:=p_ids[1]; owner_id uuid; result jsonb;
begin
 if current_setting('role',true)='service_role' then actor:=p_user;
 else
   perform openworld_private.check_gate();
   if p_user is distinct from actor then raise exception 'Account mismatch'; end if;
 end if;
 if coalesce(cardinality(p_ids),0) not between 1 and 24 then raise exception 'Invalid selection'; end if;
 if p_op='stats' then
  select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'plays',coalesce(s.total,0),'comments',
    (select count(*) from ow_catalog.comments m where m.creation=c.id))),'[]') into result
    from public.creations c left join ow_catalog.plays s on s.creation=c.id where c.id=any(p_ids) and c.state='live';
  return result;
 end if;
 select owner into owner_id from public.creations where id=target and state='live';
 if not found then raise exception 'Creation unavailable'; end if;
 if p_op='feed' then
  return jsonb_build_object('comments',coalesce((select jsonb_agg(j order by posted desc) from
   (select m.posted,jsonb_build_object('id',m.id,'name',coalesce(nullif(p.display_name,''),p.username),
    'body',m.body,'mine',m.author=actor,'at',floor(extract(epoch from m.posted)*1000)) j
    from ow_catalog.comments m join public.profiles p on p.id=m.author where m.creation=target
    order by m.posted desc,m.id limit 20 offset 20*greatest(0,least(500,p_page))) t),'[]'),
   'updates',coalesce((select jsonb_agg(j order by version desc) from
    (select version,jsonb_build_object('version',version,'title',title,'body',summary,
    'at',floor(extract(epoch from published)*1000)) j from ow_catalog.releases
    where creation=target order by version desc limit 30) t),'[]'));
 end if;
 if p_op='join' then
  if exists(select 1 from public.creations where id=target and kind in ('template','area')) then
   insert into ow_catalog.plays values(target,1) on conflict(creation) do update set total=ow_catalog.plays.total+1;
  end if;
  return 'true'::jsonb;
 end if;
 if actor is null or public.hub_banned(actor) then raise exception 'Account required'; end if;
 if p_op='post' then
  perform pg_advisory_xact_lock(hashtextextended(actor::text,2026));
  if exists(select 1 from ow_catalog.comments where author=actor and posted>now()-interval '5 seconds')
    then raise exception 'Please wait a few seconds before commenting again.'; end if;
  insert into ow_catalog.comments(creation,author,body) values(target,actor,btrim(p_body));
 elsif p_op='remove' then
  delete from ow_catalog.comments where creation=target and id=p_body::uuid and
   (author=actor or owner_id=actor or public.hub_rank(actor)>0);
  if not found then raise exception 'Comment cannot be removed.'; end if;
 else raise exception 'Invalid action'; end if;
 return 'true'::jsonb;
end $$;
revoke all on function ow_catalog.activity(uuid,text,text[],text,int) from public;
grant execute on function ow_catalog.activity(uuid,text,text[],text,int) to anon,authenticated,service_role;
create function public.community_activity(p_op text,p_ids text[],p_body text,p_page int)
returns jsonb language sql security invoker set search_path='' as $$
 select ow_catalog.activity(auth.uid(),p_op,p_ids,p_body,p_page)
$$;
revoke all on function public.community_activity(text,text[],text,int) from public;
grant execute on function public.community_activity(text,text[],text,int) to anon,authenticated;
create function public.hub_activity(p_user uuid,p_op text,p_ids text[],p_body text,p_page int)
returns jsonb language sql security invoker set search_path='' as $$
 select ow_catalog.activity(p_user,p_op,p_ids,p_body,p_page)
$$;
revoke all on function public.hub_activity(uuid,text,text[],text,int) from public,anon,authenticated;
grant execute on function public.hub_activity(uuid,text,text[],text,int) to service_role;
notify pgrst,'reload schema';
