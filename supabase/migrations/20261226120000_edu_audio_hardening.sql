-- v0.6 hardening of the educational audio module (audit findings A1-A6). Additive; not applied anywhere.

-- A1: v0.5 revoked EXECUTE from public but never granted it to service_role, so the edge function
--     could not record spending at all. Grant explicitly, as the repo's TTS reservation migration does.
grant execute on function public.edu_audio_record_spend(uuid, numeric, text) to service_role;

-- A2/A3: concurrent requests could both pass the budget check before either recorded its spend,
--        and a retry could pay twice. Reserve atomically BEFORE the provider call, with an idempotency key.
create table if not exists public.edu_audio_reservations (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (idempotency_key ~ '^[0-9a-f]{64}$'),
  budget_id uuid not null references public.edu_audio_budgets(id),
  amount_eur numeric not null check (amount_eur >= 0),
  status text not null check (status in ('reserved','committed','released')),
  result_path text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.edu_audio_reservations enable row level security;

-- Returns the existing row for a repeated key (no second charge); otherwise reserves under a row lock.
create or replace function public.edu_audio_reserve(_budget_id uuid, _key text, _amount_eur numeric)
returns table(reservation_id uuid, status text, result_path text, replay boolean)
language plpgsql security definer set search_path = public as $$
declare b public.edu_audio_budgets; r public.edu_audio_reservations; held numeric;
begin
  select * into r from public.edu_audio_reservations where idempotency_key = _key;
  if found then
    if r.status = 'released' then
      -- a failed earlier attempt: the key is reused (v0.7 migration reopens the row in place;
      -- no hard delete, so the reservation history is kept)
      null;
    else
      return query select r.id, r.status, r.result_path, true; return;
    end if;
  end if;
  select * into b from public.edu_audio_budgets where id = _budget_id for update;
  if not found then raise exception 'edu_audio: budget missing'; end if;
  select coalesce(sum(amount_eur),0) into held from public.edu_audio_reservations where budget_id = _budget_id and status = 'reserved';
  if b.spent_eur + held + _amount_eur > b.limit_eur then raise exception 'edu_audio: limit exceeded'; end if;
  insert into public.edu_audio_reservations(idempotency_key, budget_id, amount_eur, status)
    values (_key, _budget_id, _amount_eur, 'reserved')
    on conflict (idempotency_key) do update set status = 'reserved', amount_eur = excluded.amount_eur, updated_at = now()
    returning * into r;
  return query select r.id, r.status, r.result_path, false;
end $$;

create or replace function public.edu_audio_commit(_reservation_id uuid, _result_path text, _note text)
returns void language plpgsql security definer set search_path = public as $$
declare r public.edu_audio_reservations;
begin
  select * into r from public.edu_audio_reservations where id = _reservation_id for update;
  if not found or r.status <> 'reserved' then raise exception 'edu_audio: reservation not open'; end if;
  update public.edu_audio_budgets set spent_eur = spent_eur + r.amount_eur where id = r.budget_id;
  insert into public.edu_audio_spend_ledger(budget_id, amount_eur, note) values (r.budget_id, r.amount_eur, _note);
  update public.edu_audio_reservations set status = 'committed', result_path = _result_path, updated_at = now() where id = r.id;
end $$;

create or replace function public.edu_audio_release(_reservation_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.edu_audio_reservations set status = 'released', updated_at = now()
   where id = _reservation_id and status = 'reserved';
end $$;

revoke all on function public.edu_audio_reserve(uuid, text, numeric) from public, anon, authenticated;
revoke all on function public.edu_audio_commit(uuid, text, text) from public, anon, authenticated;
revoke all on function public.edu_audio_release(uuid) from public, anon, authenticated;
grant execute on function public.edu_audio_reserve(uuid, text, numeric) to service_role;
grant execute on function public.edu_audio_commit(uuid, text, text) to service_role;
grant execute on function public.edu_audio_release(uuid) to service_role;

-- A4: approval workflow must be the only way to change state; reviews are append-only.
create or replace function public.edu_audio_block_review_edits() returns trigger language plpgsql as $$
begin raise exception 'edu_audio_reviews is append-only'; end $$;
drop trigger if exists edu_audio_reviews_append_only on public.edu_audio_reviews;
create trigger edu_audio_reviews_append_only before update or delete on public.edu_audio_reviews
  for each row execute function public.edu_audio_block_review_edits();

-- A5: storage objects in the private bucket: admins may read (for review); nobody else; writes only by service role.
create policy edu_audio_objects_admin_read on storage.objects for select to authenticated
  using (bucket_id = 'edu-audio' and public.has_role(auth.uid(), 'admin'));
