-- v0.7 speech engineering remediation (feature/educational-audio). Additive; NOT applied to any project.
-- A1.5-A1.7  approval bound to persisted, authenticated verification evidence; enforced in the database
-- A1.8-A1.10 reservation state machine: lock order, idempotent commit/release, billing-uncertain, expiry, reconciliation
-- A1.11      narration cache (private, service-role only)
-- A1.12      provider-specific spending limits enforced in the database

-- ============================================================ reservations (educational audio)
alter table public.edu_audio_reservations drop constraint if exists edu_audio_reservations_status_check;
alter table public.edu_audio_reservations add constraint edu_audio_reservations_status_check
  check (status in ('reserved','committed','released','uncertain','expired'));
alter table public.edu_audio_reservations add column if not exists expires_at timestamptz not null default now() + interval '15 minutes';
alter table public.edu_audio_reservations add column if not exists attempts int not null default 1;
alter table public.edu_audio_reservations add column if not exists outcome_note text;
alter table public.edu_audio_reservations add column if not exists settled_by uuid;

-- Lock order: budget row first (serialises every reservation on one budget), then the key row.
-- A key that already holds money (reserved/uncertain/committed) is a replay: no second reservation.
-- A released or expired key is reopened in place (attempts+1), never deleted, so history is kept.
create or replace function public.edu_audio_reserve(_budget_id uuid, _key text, _amount_eur numeric)
returns table(reservation_id uuid, status text, result_path text, replay boolean)
language plpgsql security definer set search_path = public as $$
declare b public.edu_audio_budgets; r public.edu_audio_reservations; held numeric;
begin
  if _amount_eur is null or _amount_eur < 0 then raise exception 'edu_audio: bad amount'; end if;
  select * into b from public.edu_audio_budgets where id = _budget_id for update;
  if not found then raise exception 'edu_audio: budget missing'; end if;
  select * into r from public.edu_audio_reservations where idempotency_key = _key for update;
  if found then
    if r.budget_id <> _budget_id then raise exception 'edu_audio: key belongs to another budget'; end if;
    if r.status in ('reserved','uncertain','committed') then
      return query select r.id, r.status, r.result_path, true; return;
    end if;
  end if;
  select coalesce(sum(x.amount_eur),0) into held from public.edu_audio_reservations x
   where x.budget_id = _budget_id and x.status in ('reserved','uncertain') and x.idempotency_key <> _key;
  if b.spent_eur + held + _amount_eur > b.limit_eur then raise exception 'edu_audio: limit exceeded'; end if;
  if r.id is not null then
    update public.edu_audio_reservations set status = 'reserved', amount_eur = _amount_eur, attempts = attempts + 1,
      expires_at = now() + interval '15 minutes', updated_at = now(), outcome_note = null where id = r.id returning * into r;
  else
    insert into public.edu_audio_reservations(idempotency_key, budget_id, amount_eur, status)
      values (_key, _budget_id, _amount_eur, 'reserved') returning * into r;
  end if;
  return query select r.id, r.status, r.result_path, false;
end $$;

drop function if exists public.edu_audio_commit(uuid, text, text);
drop function if exists public.edu_audio_release(uuid);
-- Idempotent commit: a second commit of the same reservation records nothing and reports 'already_committed'.
-- Committing from 'uncertain' or 'expired' is allowed (the provider did bill). If that would break the hard limit,
-- the spend is still written to the ledger and the reservation stays 'uncertain' for reconciliation.
create or replace function public.edu_audio_commit(_reservation_id uuid, _result_path text, _note text)
returns text language plpgsql security definer set search_path = public as $$
declare r public.edu_audio_reservations;
begin
  select * into r from public.edu_audio_reservations where id = _reservation_id for update;
  if not found then raise exception 'edu_audio: reservation missing'; end if;
  if r.status = 'committed' then return 'already_committed'; end if;
  if r.status = 'released' then raise exception 'edu_audio: reservation was released; reconcile instead'; end if;
  perform 1 from public.edu_audio_budgets where id = r.budget_id for update;
  begin
    update public.edu_audio_budgets set spent_eur = spent_eur + r.amount_eur where id = r.budget_id;
    insert into public.edu_audio_spend_ledger(budget_id, amount_eur, note) values (r.budget_id, r.amount_eur, _note);
    update public.edu_audio_reservations set status = 'committed', result_path = _result_path, updated_at = now() where id = r.id;
    return 'committed';
  exception when check_violation then
    insert into public.edu_audio_spend_ledger(budget_id, amount_eur, note) values (r.budget_id, r.amount_eur, 'OVER LIMIT (reconcile): ' || _note);
    update public.edu_audio_reservations set status = 'uncertain', outcome_note = 'billed but over limit', updated_at = now() where id = r.id;
    return 'uncertain_over_limit';
  end;
end $$;

-- Idempotent release: only an open reservation is released; everything else reports why and changes nothing.
create or replace function public.edu_audio_release(_reservation_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare r public.edu_audio_reservations;
begin
  select * into r from public.edu_audio_reservations where id = _reservation_id for update;
  if not found then return 'missing'; end if;
  if r.status = 'reserved' then
    update public.edu_audio_reservations set status = 'released', updated_at = now() where id = r.id; return 'released';
  end if;
  if r.status = 'released' then return 'already_released'; end if;
  if r.status = 'committed' then return 'committed_not_released'; end if;
  return 'needs_reconciliation'; -- uncertain / expired: we do not know whether the provider billed
end $$;

-- Provider outcome unknown (timeout after the request was sent, connection lost): hold the money, flag for review.
create or replace function public.edu_audio_mark_uncertain(_reservation_id uuid, _note text)
returns text language plpgsql security definer set search_path = public as $$
begin
  update public.edu_audio_reservations set status = 'uncertain', outcome_note = _note, updated_at = now()
   where id = _reservation_id and status = 'reserved';
  return case when found then 'uncertain' else 'unchanged' end;
end $$;

-- Sweep: open reservations past their expiry become 'expired' (they stop counting as held; a late commit still records).
create or replace function public.edu_audio_expire_stale()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update public.edu_audio_reservations set status = 'expired', outcome_note = coalesce(outcome_note,'expired unsettled'), updated_at = now()
   where status = 'reserved' and expires_at < now();
  get diagnostics n = row_count; return n;
end $$;

-- Reconciliation after checking the provider's usage dashboard or invoice: billed -> spend recorded; not billed -> released.
create or replace function public.edu_audio_reconcile(_reservation_id uuid, _billed boolean, _evidence text, _by uuid)
returns text language plpgsql security definer set search_path = public as $$
declare r public.edu_audio_reservations;
begin
  if _evidence is null or length(trim(_evidence)) < 10 then raise exception 'edu_audio: reconciliation needs evidence'; end if;
  if _by is null then raise exception 'edu_audio: reconciliation needs a named user'; end if;
  select * into r from public.edu_audio_reservations where id = _reservation_id for update;
  if not found then raise exception 'edu_audio: reservation missing'; end if;
  if r.status not in ('uncertain','expired') then return 'not_uncertain'; end if;
  if _billed then
    if not exists (select 1 from public.edu_audio_spend_ledger l where l.budget_id = r.budget_id and l.note like 'OVER LIMIT (reconcile)%' and l.amount_eur = r.amount_eur and l.created_at >= r.created_at) then
      update public.edu_audio_budgets set spent_eur = spent_eur + r.amount_eur where id = r.budget_id; -- may raise if over limit: then raise the limit first, deliberately
      insert into public.edu_audio_spend_ledger(budget_id, amount_eur, note) values (r.budget_id, r.amount_eur, 'reconciled as billed: ' || _evidence);
    end if;
    update public.edu_audio_reservations set status = 'committed', settled_by = _by, outcome_note = 'reconciled billed: ' || _evidence, updated_at = now() where id = r.id;
    return 'committed';
  end if;
  update public.edu_audio_reservations set status = 'released', settled_by = _by, outcome_note = 'reconciled not billed: ' || _evidence, updated_at = now() where id = r.id;
  return 'released';
end $$;

revoke all on function public.edu_audio_commit(uuid, text, text) from public, anon, authenticated;
revoke all on function public.edu_audio_release(uuid) from public, anon, authenticated;
revoke all on function public.edu_audio_reserve(uuid, text, numeric) from public, anon, authenticated;
revoke all on function public.edu_audio_mark_uncertain(uuid, text) from public, anon, authenticated;
revoke all on function public.edu_audio_expire_stale() from public, anon, authenticated;
revoke all on function public.edu_audio_reconcile(uuid, boolean, text, uuid) from public, anon, authenticated;
grant execute on function public.edu_audio_reserve(uuid, text, numeric), public.edu_audio_commit(uuid, text, text), public.edu_audio_release(uuid),
  public.edu_audio_mark_uncertain(uuid, text), public.edu_audio_expire_stale(), public.edu_audio_reconcile(uuid, boolean, text, uuid) to service_role;

-- ============================================================ verification evidence and approval
alter table public.edu_audio_tracks add column if not exists reviewer_id uuid;
alter table public.edu_audio_tracks add column if not exists approved_verification_id bigint;

create table if not exists public.edu_audio_verifications (
  id bigserial primary key,
  book_id text not null, track_id text not null, speed text not null, version int not null,
  text_sha256 text not null check (text_sha256 ~ '^[0-9a-f]{64}$'),
  audio_sha256 text not null check (audio_sha256 ~ '^[0-9a-f]{64}$'),
  provider_transcript text,
  asr_transcript text not null check (length(trim(asr_transcript)) > 0),
  asr_model text not null check (length(trim(asr_model)) > 0),
  discrepancies jsonb not null check (jsonb_typeof(discrepancies) = 'array'),
  evidence_sha256 text not null unique check (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid,
  created_at timestamptz not null default now(),
  foreign key (book_id, track_id, speed, version) references public.edu_audio_tracks(book_id, track_id, speed, version)
);
create table if not exists public.edu_audio_adjudications (
  id bigserial primary key,
  verification_id bigint not null references public.edu_audio_verifications(id),
  discrepancy_index int not null check (discrepancy_index >= 0),
  decision text not null check (decision in ('recogniser_error','genuine_error')),
  reviewer_id uuid not null,
  note text not null check (length(trim(note)) > 0),
  created_at timestamptz not null default now(),
  unique (verification_id, discrepancy_index)
);
create table if not exists public.edu_audio_pronunciation_reviews (
  id bigserial primary key,
  verification_id bigint not null unique references public.edu_audio_verifications(id),
  reviewer_id uuid not null,
  verdict text not null check (verdict in ('pass','fail')),
  notes text not null default '',
  created_at timestamptz not null default now()
);
alter table public.edu_audio_verifications enable row level security;
alter table public.edu_audio_adjudications enable row level security;
alter table public.edu_audio_pronunciation_reviews enable row level security;
create policy edu_audio_verifications_admin_read on public.edu_audio_verifications for select to authenticated using (public.has_role(auth.uid(), 'admin'));
create policy edu_audio_adjudications_admin_read on public.edu_audio_adjudications for select to authenticated using (public.has_role(auth.uid(), 'admin'));
create policy edu_audio_pron_admin_read on public.edu_audio_pronunciation_reviews for select to authenticated using (public.has_role(auth.uid(), 'admin'));

-- Evidence is append-only.
drop trigger if exists edu_audio_verifications_append_only on public.edu_audio_verifications;
create trigger edu_audio_verifications_append_only before update or delete on public.edu_audio_verifications for each row execute function public.edu_audio_block_review_edits();
drop trigger if exists edu_audio_adjudications_append_only on public.edu_audio_adjudications;
create trigger edu_audio_adjudications_append_only before update or delete on public.edu_audio_adjudications for each row execute function public.edu_audio_block_review_edits();
drop trigger if exists edu_audio_pron_append_only on public.edu_audio_pronunciation_reviews;
create trigger edu_audio_pron_append_only before update or delete on public.edu_audio_pronunciation_reviews for each row execute function public.edu_audio_block_review_edits();

-- True only if the verification covers this exact version and checksums, has no provider mismatch, every ASR
-- discrepancy is adjudicated as a recogniser error, and pronunciation passed.
create or replace function public.edu_audio_evidence_ok(_v bigint, _book text, _track text, _speed text, _version int, _text text, _audio text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare v public.edu_audio_verifications; d jsonb;
begin
  select * into v from public.edu_audio_verifications where id = _v;
  if not found then return false; end if;
  if v.book_id <> _book or v.track_id <> _track or v.speed <> _speed or v.version <> _version then return false; end if;
  if v.text_sha256 <> _text or _audio is null or v.audio_sha256 <> _audio then return false; end if;
  for d in select * from jsonb_array_elements(v.discrepancies) loop
    if d->>'source' = 'provider' then return false; end if;
    if not exists (select 1 from public.edu_audio_adjudications a where a.verification_id = _v and a.discrepancy_index = (d->>'index')::int and a.decision = 'recogniser_error') then return false; end if;
  end loop;
  if not exists (select 1 from public.edu_audio_pronunciation_reviews p where p.verification_id = _v and p.verdict = 'pass') then return false; end if;
  return true;
end $$;

-- Guard on the track table: approval only through edu_audio_approve(); checksums of an approved version are frozen.
create or replace function public.edu_audio_tracks_guard() returns trigger language plpgsql as $$
begin
  if old.state = 'approved' and (new.text_sha256 is distinct from old.text_sha256 or new.audio_sha256 is distinct from old.audio_sha256 or new.storage_path is distinct from old.storage_path) then
    raise exception 'edu_audio: an approved version is immutable';
  end if;
  if new.state = 'approved' and old.state is distinct from 'approved' then
    if coalesce(current_setting('edu_audio.approving', true), '') <> 'on' then raise exception 'edu_audio: approve only through edu_audio_approve()'; end if;
    if new.reviewer_id is null or new.approved_verification_id is null
       or not public.edu_audio_evidence_ok(new.approved_verification_id, new.book_id, new.track_id, new.speed, new.version, new.text_sha256, new.audio_sha256) then
      raise exception 'edu_audio: verification evidence does not allow approval';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists edu_audio_tracks_guard on public.edu_audio_tracks;
create trigger edu_audio_tracks_guard before update on public.edu_audio_tracks for each row execute function public.edu_audio_tracks_guard();
-- inserting a row directly as approved is refused as well
create or replace function public.edu_audio_tracks_insert_guard() returns trigger language plpgsql as $$
begin if new.state = 'approved' then raise exception 'edu_audio: a new version cannot start approved'; end if; return new; end $$;
drop trigger if exists edu_audio_tracks_insert_guard on public.edu_audio_tracks;
create trigger edu_audio_tracks_insert_guard before insert on public.edu_audio_tracks for each row execute function public.edu_audio_tracks_insert_guard();

-- Human steps, each bound to the authenticated caller (auth.uid()), never to a name typed in a request.
create or replace function public.edu_audio_adjudicate(_verification_id bigint, _index int, _decision text, _note text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); v public.edu_audio_verifications;
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  select * into v from public.edu_audio_verifications where id = _verification_id;
  if not found then raise exception 'edu_audio: verification missing'; end if;
  if not exists (select 1 from jsonb_array_elements(v.discrepancies) d where (d->>'index')::int = _index) then raise exception 'edu_audio: no such discrepancy'; end if;
  insert into public.edu_audio_adjudications(verification_id, discrepancy_index, decision, reviewer_id, note) values (_verification_id, _index, _decision, uid, _note);
end $$;

create or replace function public.edu_audio_review_pronunciation(_verification_id bigint, _verdict text, _notes text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  insert into public.edu_audio_pronunciation_reviews(verification_id, reviewer_id, verdict, notes) values (_verification_id, uid, _verdict, coalesce(_notes,''));
end $$;

-- Four-eyes: the person who generated the take cannot approve it.
create or replace function public.edu_audio_approve(_book text, _track text, _speed text, _version int, _verification_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); t public.edu_audio_tracks;
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  select * into t from public.edu_audio_tracks where book_id = _book and track_id = _track and speed = _speed and version = _version for update;
  if not found then raise exception 'edu_audio: version missing'; end if;
  if t.state <> 'in_review' then raise exception 'edu_audio: version is %, not in_review', t.state; end if;
  if t.created_by = uid then raise exception 'edu_audio: the generator cannot approve their own take'; end if;
  perform set_config('edu_audio.approving', 'on', true);
  update public.edu_audio_tracks set state = 'approved', reviewer = uid::text, reviewer_id = uid, reviewed_at = now(), approved_verification_id = _verification_id
   where book_id = _book and track_id = _track and speed = _speed and version = _version;
  perform set_config('edu_audio.approving', 'off', true);
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note)
    values (_book, _track, _speed, _version, 'in_review', 'approved', uid::text, 'verification ' || _verification_id);
end $$;

revoke all on function public.edu_audio_adjudicate(bigint, int, text, text), public.edu_audio_review_pronunciation(bigint, text, text),
  public.edu_audio_approve(text, text, text, int, bigint), public.edu_audio_evidence_ok(bigint, text, text, text, int, text, text) from public, anon;
grant execute on function public.edu_audio_adjudicate(bigint, int, text, text), public.edu_audio_review_pronunciation(bigint, text, text),
  public.edu_audio_approve(text, text, text, int, bigint) to authenticated;

-- ============================================================ narration cache
create table if not exists public.speech_cache (
  cache_key text primary key check (cache_key ~ '^[0-9a-f]{64}$'),
  scope text not null check (scope ~ '^book:[0-9a-f-]{36}$'),
  storage_path text not null unique,
  content_type text not null check (content_type in ('audio/mpeg','audio/wav')),
  audio_sha256 text not null check (audio_sha256 ~ '^[0-9a-f]{64}$'),
  bytes int not null check (bytes > 0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists speech_cache_scope on public.speech_cache(scope);
alter table public.speech_cache enable row level security; -- no policies: service role only
insert into storage.buckets (id, name, public) values ('speech-cache', 'speech-cache', false) on conflict (id) do nothing;
-- Purging (expired rows, or a whole book scope) is done by the service-role runtime in speech/cache.ts
-- (purgeNarrationCache), which removes the storage objects first and then the rows. No DELETE in migrations.
-- Expired rows are already ignored on read (expires_at > now()).


-- ============================================================ provider-specific spending limits
create table if not exists public.speech_spend_limits (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('openai','elevenlabs')),
  model text not null default '*',
  unit text not null check (unit in ('characters','audio_seconds','requests')),
  period text not null check (period in ('day','month')),
  limit_units numeric not null check (limit_units >= 0),
  approved_by text not null check (length(trim(approved_by)) > 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists speech_spend_limits_one_active on public.speech_spend_limits(provider, model, unit, period) where active;
create table if not exists public.speech_spend_reservations (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique,
  limit_id uuid not null references public.speech_spend_limits(id),
  provider text not null, model text not null, unit text not null,
  units numeric not null check (units >= 0),
  period_start date not null,
  status text not null check (status in ('reserved','consumed','not_consumed','uncertain','expired')),
  expires_at timestamptz not null default now() + interval '10 minutes',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.speech_spend_limits enable row level security;
alter table public.speech_spend_reservations enable row level security;

create or replace function public.speech_spend_reserve(_provider text, _model text, _unit text, _units numeric, _key text)
returns table(reservation_id uuid, replay boolean)
language plpgsql security definer set search_path = public as $$
declare l public.speech_spend_limits; r public.speech_spend_reservations; used numeric; ps date;
begin
  select * into l from public.speech_spend_limits
   where provider = _provider and unit = _unit and active and (model = _model or model = '*')
   order by (model = _model) desc limit 1 for update;
  if not found then raise exception 'speech_spend: no_limit configured for % %', _provider, _unit; end if;
  ps := case when l.period = 'day' then current_date else date_trunc('month', current_date)::date end;
  select * into r from public.speech_spend_reservations where idempotency_key = _key;
  if found then return query select r.id, true; return; end if;
  select coalesce(sum(units),0) into used from public.speech_spend_reservations
   where limit_id = l.id and period_start = ps and status in ('reserved','consumed','uncertain');
  if used + _units > l.limit_units then raise exception 'speech_spend: limit reached (% of % %)', used, l.limit_units, l.unit; end if;
  insert into public.speech_spend_reservations(idempotency_key, limit_id, provider, model, unit, units, period_start, status)
    values (_key, l.id, _provider, _model, _unit, _units, ps, 'reserved') returning * into r;
  return query select r.id, false;
end $$;

create or replace function public.speech_spend_settle(_reservation_id uuid, _outcome text)
returns text language plpgsql security definer set search_path = public as $$
declare r public.speech_spend_reservations;
begin
  if _outcome not in ('consumed','not_consumed','uncertain') then raise exception 'speech_spend: bad outcome'; end if;
  select * into r from public.speech_spend_reservations where id = _reservation_id for update;
  if not found then return 'missing'; end if;
  if r.status = _outcome then return 'already_' || _outcome; end if;
  if r.status in ('consumed','not_consumed') then return 'settled_' || r.status; end if; -- final states never change
  update public.speech_spend_reservations set status = _outcome, updated_at = now() where id = r.id;
  return _outcome;
end $$;
create or replace function public.speech_spend_expire_stale()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update public.speech_spend_reservations set status = 'uncertain', updated_at = now() where status = 'reserved' and expires_at < now();
  get diagnostics n = row_count; return n; -- unknown outcome keeps counting against the limit (conservative)
end $$;
revoke all on function public.speech_spend_reserve(text, text, text, numeric, text), public.speech_spend_settle(uuid, text), public.speech_spend_expire_stale() from public, anon, authenticated;
grant execute on function public.speech_spend_reserve(text, text, text, numeric, text), public.speech_spend_settle(uuid, text), public.speech_spend_expire_stale() to service_role;
