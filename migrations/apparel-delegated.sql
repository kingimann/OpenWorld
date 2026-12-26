-- Optional server delegation. Requires community.sql and apparel-trades.sql.
begin;
create or replace function public.apparel_trade(
 p_op uuid,p_b uuid,p_before_a jsonb default null,p_before_b jsonb default null,
 p_after_a jsonb default null,p_after_b jsonb default null,p_cancel boolean default false
) returns text language plpgsql security definer set search_path='' as $$
declare actor uuid := auth.uid();
begin
 perform openworld_private.check_gate();
 if actor is null or coalesce((auth.jwt()->>'is_anonymous')::boolean,false)
 then raise exception 'Account required' using errcode='42501'; end if;
 return public.commit_apparel(p_op,actor,p_b,p_before_a,p_before_b,p_after_a,p_after_b,p_cancel);
end $$;
revoke all on function public.apparel_trade(uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.apparel_trade(uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean) to authenticated;

-- Probe the same gateway before the server starts accepting trades. No player data.
create or replace function public.apparel_ready()
returns boolean language plpgsql security definer set search_path='' as $$
begin
 perform openworld_private.check_gate();
 return exists(select 1 from pg_trigger where tgrelid='public.player_state'::regclass
  and tgname='guard_apparel_commit' and tgenabled in ('O','A'))
 and has_function_privilege('authenticated','public.apparel_trade(uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean)','execute')
 and not has_function_privilege('anon','public.apparel_trade(uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean)','execute')
 and not has_function_privilege('authenticated','public.commit_apparel(uuid,uuid,uuid,jsonb,jsonb,jsonb,jsonb,boolean)','execute');
end $$;
revoke all on function public.apparel_ready() from public,anon,authenticated;
grant execute on function public.apparel_ready() to anon;
notify pgrst, 'reload schema';
commit;
