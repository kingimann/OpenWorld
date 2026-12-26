-- Apply after gameplay.sql. Deploy marker-aware writers first.
begin;
create table if not exists public.apparel_receipts (
  operation uuid primary key,
  a uuid not null, b uuid not null, committed boolean not null,
  created_at timestamptz not null default now()
);
alter table public.apparel_receipts enable row level security;
revoke all on public.apparel_receipts from public,anon,authenticated;

create or replace function public.guard_apparel_commit()
returns trigger language plpgsql set search_path='' as $$
begin
  if (new.state->>'_tradeCommit') is distinct from (old.state->>'_tradeCommit')
     and ((new.state->>'_tradeCommit') is null or
       current_setting('openworld.trade_commit',true) is distinct from (new.state->>'_tradeCommit'))
  then raise exception 'Trade revision changed. Reload player state.'; end if;
  return new;
end $$;
revoke all on function public.guard_apparel_commit() from public,anon,authenticated;
drop trigger if exists guard_apparel_commit on public.player_state;
create trigger guard_apparel_commit before update of state on public.player_state
for each row execute function public.guard_apparel_commit();

create or replace function public.commit_apparel(
 p_op uuid,p_a uuid,p_b uuid,p_before_a jsonb default null,p_before_b jsonb default null,
 p_after_a jsonb default null,p_after_b jsonb default null,p_cancel boolean default false
) returns text language plpgsql security definer set search_path='' as $$
declare
 seen public.apparel_receipts%rowtype;
 ok boolean := false;
begin
 if p_op is null or p_a is null or p_b is null or p_a=p_b then raise exception 'Invalid participants'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_op::text,0));
 select * into seen from public.apparel_receipts where operation=p_op;
 if found then
   if seen.a<>p_a or seen.b<>p_b then raise exception 'Trade participant mismatch'; end if;
   return case when seen.committed then 'committed' else 'refused' end;
 end if;
 if not p_cancel then
   if p_before_a is null or p_before_b is null or jsonb_typeof(p_after_a) is distinct from 'object'
     or jsonb_typeof(p_after_b) is distinct from 'object'
     or p_after_a->>'_tradeCommit' is distinct from p_op::text
     or p_after_b->>'_tradeCommit' is distinct from p_op::text
     or greatest(octet_length(p_after_a::text),octet_length(p_after_b::text))>16000
     then raise exception 'Invalid pack snapshots'; end if;
   insert into public.player_state(user_id) select u from unnest(array[p_a,p_b]) u order by u
     on conflict(user_id) do nothing;
   perform 1 from public.player_state where user_id in (p_a,p_b) order by user_id for update;
   if (select state from public.player_state where user_id=p_a)=p_before_a and
      (select state from public.player_state where user_id=p_b)=p_before_b then
     perform set_config('openworld.trade_commit',p_op::text,true);
     update public.player_state set state=case when user_id=p_a then p_after_a else p_after_b end,updated_at=now()
       where user_id in (p_a,p_b);
     ok:=true;
   end if;
 end if;
 insert into public.apparel_receipts(operation,a,b,committed) values(p_op,p_a,p_b,ok);
 return case when ok then 'committed' else 'refused' end;
end $$;
revoke all on function public.commit_apparel(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.commit_apparel(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean) to service_role;
commit;