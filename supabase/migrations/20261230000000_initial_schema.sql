create extension if not exists pgcrypto with schema extensions;

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null unique,
  name text not null default '',
  created_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, name)
  values (
    new.id,
    lower(new.email),
    coalesce(new.raw_user_meta_data ->> 'name', split_part(new.email, '@', 1))
  )
  on conflict (id) do update
  set email = excluded.email, name = excluded.name;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert or update of email, raw_user_meta_data on auth.users
for each row execute function public.handle_new_user();

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  user_id uuid not null references public.profiles (id) on delete cascade,
  service text not null check (service in (
    'Brand & Graphics',
    'Creative Content',
    'AI-Assisted Production',
    'Web Design',
    'Other / not sure yet'
  )),
  details text not null check (char_length(details) between 15 and 3000),
  timeline text,
  budget text,
  status text not null default 'received' check (status in (
    'received', 'reviewing', 'quoted', 'in_progress',
    'awaiting_payment', 'paid', 'completed', 'cancelled'
  )),
  created_at timestamptz not null default now()
);

create table if not exists public.tickets (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  user_id uuid not null references public.profiles (id) on delete cascade,
  subject text not null check (char_length(subject) between 1 and 120),
  message text not null check (char_length(message) between 5 and 1500),
  status text not null default 'open' check (status in (
    'open', 'in_progress', 'waiting_customer', 'resolved', 'closed'
  )),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets (id) on delete cascade,
  sender_type text not null check (sender_type in ('customer', 'admin')),
  sender_name text not null,
  message text not null check (char_length(message) between 2 and 3000),
  created_at timestamptz not null default now()
);

create index if not exists idx_orders_user_created
  on public.orders (user_id, created_at desc);
create index if not exists idx_tickets_user_created
  on public.tickets (user_id, created_at desc);
create index if not exists idx_ticket_messages_ticket_created
  on public.ticket_messages (ticket_id, created_at);

create table if not exists public.payment_invoices (
  reference text primary key references public.orders (reference) on delete cascade,
  amount_nanoton numeric(20, 0) not null check (amount_nanoton > 0),
  status text not null default 'pending' check (status in ('pending', 'paid')),
  transaction_hash text unique,
  transaction_lt text,
  notification_sent boolean not null default false,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create table if not exists public.ton_transactions (
  hash text primary key,
  logical_time text not null,
  amount_nanoton numeric(20, 0) not null,
  reference text,
  received_at timestamptz not null default now()
);

create index if not exists idx_ton_transactions_reference
  on public.ton_transactions (reference);

create table if not exists public.ton_scan_state (
  id smallint primary key check (id = 1),
  last_lt numeric(30, 0) not null default 0
);
insert into public.ton_scan_state (id, last_lt) values (1, 0)
on conflict (id) do nothing;

create table if not exists public.rate_limits (
  bucket_key text primary key,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count > 0)
);

alter table public.profiles enable row level security;
alter table public.orders enable row level security;
alter table public.tickets enable row level security;
alter table public.ticket_messages enable row level security;
alter table public.payment_invoices enable row level security;
alter table public.ton_transactions enable row level security;
alter table public.ton_scan_state enable row level security;
alter table public.rate_limits enable row level security;

create or replace function public.consume_rate_limit(
  p_bucket_key text,
  p_maximum integer,
  p_now_ms bigint,
  p_window_ms bigint
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_count integer;
  current_window timestamptz := to_timestamp(p_now_ms / 1000.0);
begin
  insert into public.rate_limits (bucket_key, window_started_at, request_count)
  values (p_bucket_key, current_window, 1)
  on conflict (bucket_key) do update
  set request_count = case
        when public.rate_limits.window_started_at <=
          current_window - make_interval(secs => p_window_ms / 1000.0)
        then 1
        else public.rate_limits.request_count + 1
      end,
      window_started_at = case
        when public.rate_limits.window_started_at <=
          current_window - make_interval(secs => p_window_ms / 1000.0)
        then current_window
        else public.rate_limits.window_started_at
      end
  returning request_count into current_count;
  delete from public.rate_limits
  where window_started_at < current_window - interval '1 day';
  return current_count <= p_maximum;
end;
$$;

create or replace function public.create_ticket(
  p_code text,
  p_user_id uuid,
  p_subject text,
  p_message text,
  p_sender_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  created_ticket public.tickets;
begin
  insert into public.tickets (code, user_id, subject, message)
  values (p_code, p_user_id, p_subject, p_message)
  returning * into created_ticket;
  insert into public.ticket_messages (ticket_id, sender_type, sender_name, message)
  values (created_ticket.id, 'customer', p_sender_name, p_message);
  return jsonb_build_object('id', created_ticket.id, 'code', created_ticket.code);
end;
$$;

create or replace function public.admin_summary()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'users', (select count(*) from public.profiles),
    'orders', (select count(*) from public.orders),
    'activeOrders', (select count(*) from public.orders where status not in ('completed', 'cancelled')),
    'tickets', (select count(*) from public.tickets),
    'activeTickets', (select count(*) from public.tickets where status not in ('resolved', 'closed'))
  );
$$;

create or replace function public.create_payment_invoice(
  p_reference text,
  p_amount_nanoton numeric
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_status text;
begin
  select status into current_status
  from public.orders where reference = p_reference for update;
  if not found then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  if current_status in ('completed', 'cancelled', 'paid') then
    raise exception 'An invoice cannot be created for this order.' using errcode = 'P0001';
  end if;
  insert into public.payment_invoices (reference, amount_nanoton)
  values (p_reference, p_amount_nanoton);
  update public.orders set status = 'awaiting_payment' where reference = p_reference;
  return jsonb_build_object('reference', p_reference, 'amount_nanoton', p_amount_nanoton::text);
exception
  when unique_violation then
    raise exception 'An invoice already exists for this order.' using errcode = 'P0001';
end;
$$;

create or replace function public.apply_ton_transaction(
  p_hash text,
  p_logical_time text,
  p_amount_nanoton numeric,
  p_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated_reference text;
  customer_email text;
  customer_name text;
begin
  insert into public.ton_transactions (hash, logical_time, amount_nanoton, reference)
  values (p_hash, p_logical_time, p_amount_nanoton, p_reference)
  on conflict (hash) do nothing;

  update public.payment_invoices
  set status = 'paid',
      transaction_hash = p_hash,
      transaction_lt = p_logical_time,
      paid_at = now()
  where reference = p_reference
    and amount_nanoton = p_amount_nanoton
    and status = 'pending'
    and exists (
      select 1 from public.ton_transactions
      where hash = p_hash
        and amount_nanoton = p_amount_nanoton
        and reference = p_reference
    )
  returning reference into updated_reference;

  if updated_reference is null then
    return jsonb_build_object('confirmed', false);
  end if;

  update public.orders set status = 'paid' where reference = updated_reference;
  select profiles.email, profiles.name into customer_email, customer_name
  from public.orders
  join public.profiles on profiles.id = orders.user_id
  where orders.reference = updated_reference;
  return jsonb_build_object(
    'confirmed', true,
    'reference', updated_reference,
    'email', customer_email,
    'name', customer_name
  );
end;
$$;

revoke all on function public.consume_rate_limit(text, integer, bigint, bigint) from public, anon, authenticated;
revoke all on function public.create_ticket(text, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.admin_summary() from public, anon, authenticated;
revoke all on function public.create_payment_invoice(text, numeric) from public, anon, authenticated;
revoke all on function public.apply_ton_transaction(text, text, numeric, text) from public, anon, authenticated;
grant execute on function public.consume_rate_limit(text, integer, bigint, bigint) to service_role;
grant execute on function public.create_ticket(text, uuid, text, text, text) to service_role;
grant execute on function public.admin_summary() to service_role;
grant execute on function public.create_payment_invoice(text, numeric) to service_role;
grant execute on function public.apply_ton_transaction(text, text, numeric, text) to service_role;
