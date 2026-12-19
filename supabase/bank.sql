-- OpenWorld banks: one bank account per player account, used by the game
-- server's bank.js (deposit and withdraw cash at a bank teller or ATM, send
-- money to other players).
-- Safe to run again: everything is "if not exists" / "create or replace".
-- Run it after friends.sql (it reads profiles.username and display_name).
--
-- Who touches what:
--   * Only the game server, with the secret key (service_role), calls the
--     bank_* functions, after checking that the player stands at a bank and
--     that the cash really left (or will reach) their purse. Players can't
--     call them, read or write the tables.
--   * Every change is one statement on a locked row, so two servers can't spend
--     the same money twice, and every move lands in bank_log.

create table if not exists public.bank_accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  balance bigint not null default 0 check (balance >= 0 and balance <= 99999999),
  opened_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.bank_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('open', 'deposit', 'withdraw', 'send', 'receive')),
  amount bigint not null,
  other uuid,
  balance bigint not null
);
create index if not exists bank_log_user on public.bank_log (user_id, at desc);

alter table public.bank_accounts enable row level security;
alter table public.bank_log enable row level security;
revoke all on public.bank_accounts from anon, authenticated;
revoke all on public.bank_log from anon, authenticated;

-- The account, or open = false.
create or replace function public.bank_get(target uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('open', true, 'balance', balance) from bank_accounts where user_id = target),
                  jsonb_build_object('open', false, 'balance', 0));
$$;

-- Opens the account (no-op when it is open already).
create or replace function public.bank_open(target uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  insert into bank_accounts (user_id) values (target) on conflict (user_id) do nothing;
  if found then insert into bank_log (user_id, kind, amount, balance) values (target, 'open', 0, 0); end if;
  return bank_get(target);
end $$;

-- delta > 0 deposits, delta < 0 withdraws. ok = false when the account is
-- closed, the balance would go below 0 or above the limit.
create or replace function public.bank_move(target uuid, delta bigint, why text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare after bigint;
begin
  if delta = 0 or abs(delta) > 999999 then return jsonb_build_object('ok', false); end if;
  update bank_accounts set balance = balance + delta, updated_at = now()
   where user_id = target and balance + delta between 0 and 99999999
   returning balance into after;
  if after is null then return jsonb_build_object('ok', false); end if;
  insert into bank_log (user_id, kind, amount, balance) values (target, case when delta > 0 then 'deposit' else 'withdraw' end, delta, after);
  return jsonb_build_object('ok', true, 'balance', after);
end $$;

-- Sends money to another player found by username (case-insensitive), else
-- by display name when exactly one player has it. Guests have no profile.
create or replace function public.bank_transfer(source uuid, recipient text, amount bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare target uuid; target_name text; matches int; left_over bigint; got bigint;
begin
  if amount < 1 or amount > 999999 then return jsonb_build_object('ok', false, 'why', 'That amount isn''t allowed.'); end if;
  select id, coalesce(nullif(display_name, ''), username) into target, target_name from profiles where lower(username) = lower(trim(recipient)) limit 1;
  if target is null then
    select count(*) into matches from profiles where lower(display_name) = lower(trim(recipient));
    if matches = 1 then select id, display_name into target, target_name from profiles where lower(display_name) = lower(trim(recipient)); end if;
    if matches > 1 then return jsonb_build_object('ok', false, 'why', 'More than one player has that name. Use their username.'); end if;
  end if;
  if target is null then return jsonb_build_object('ok', false, 'why', 'Nobody by that name has a bank account.'); end if;
  if target = source then return jsonb_build_object('ok', false, 'why', 'You can''t send money to yourself.'); end if;
  if not exists (select 1 from bank_accounts where user_id = target) then return jsonb_build_object('ok', false, 'why', target_name || ' hasn''t opened a bank account yet.'); end if;
  -- Lock both rows in a fixed order so two transfers can't deadlock.
  perform 1 from bank_accounts where user_id in (source, target) order by user_id for update;
  update bank_accounts set balance = balance - amount, updated_at = now() where user_id = source and balance >= amount returning balance into left_over;
  if left_over is null then return jsonb_build_object('ok', false, 'why', 'Your account doesn''t hold that much.'); end if;
  update bank_accounts set balance = balance + amount, updated_at = now() where user_id = target and balance + amount <= 99999999 returning balance into got;
  if got is null then raise exception 'recipient full'; end if;   -- rolls the whole call back
  insert into bank_log (user_id, kind, amount, other, balance) values (source, 'send', -amount, target, left_over), (target, 'receive', amount, source, got);
  return jsonb_build_object('ok', true, 'balance', left_over, 'to', target, 'to_name', target_name);
exception when others then
  return jsonb_build_object('ok', false, 'why', 'Their account can''t take that right now.');
end $$;

revoke all on function public.bank_get(uuid) from public, anon, authenticated;
revoke all on function public.bank_open(uuid) from public, anon, authenticated;
revoke all on function public.bank_move(uuid, bigint, text) from public, anon, authenticated;
revoke all on function public.bank_transfer(uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.bank_get(uuid) to service_role;
grant execute on function public.bank_open(uuid) to service_role;
grant execute on function public.bank_move(uuid, bigint, text) to service_role;
grant execute on function public.bank_transfer(uuid, text, bigint) to service_role;
