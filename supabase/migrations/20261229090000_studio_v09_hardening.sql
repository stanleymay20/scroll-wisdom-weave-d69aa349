-- v0.9 Studio hardening (additive; no destructive statements).
-- 1. Independent pronunciation review: the person who made or uploaded a take cannot give it the pronunciation pass
--    that approval relies on (approval itself was already four-eyes).
-- 2. Effective withdrawal: a publication records when its public copy was removed; the record and checksums stay.
-- 3. Usage metrics: generation, cached playback, storage writes and transcription are counted separately.

-- 1 ----------------------------------------------------------------------------------------------------------
create or replace function public.edu_audio_evidence_ok(_v bigint, _book text, _track text, _speed text, _version int, _text text, _audio text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare v public.edu_audio_verifications; d jsonb; creator uuid;
begin
  select * into v from public.edu_audio_verifications where id = _v;
  if not found then return false; end if;
  if v.book_id <> _book or v.track_id <> _track or v.speed <> _speed or v.version <> _version then return false; end if;
  if v.text_sha256 <> _text or _audio is null or v.audio_sha256 <> _audio then return false; end if;
  for d in select * from jsonb_array_elements(v.discrepancies) loop
    if d->>'source' = 'provider' then return false; end if;
    if not exists (select 1 from public.edu_audio_adjudications a where a.verification_id = _v and a.discrepancy_index = (d->>'index')::int and a.decision = 'recogniser_error') then return false; end if;
  end loop;
  select created_by into creator from public.edu_audio_tracks where book_id = _book and track_id = _track and speed = _speed and version = _version;
  -- v0.9: the pass must come from someone other than the take's creator
  if not exists (select 1 from public.edu_audio_pronunciation_reviews p where p.verification_id = _v and p.verdict = 'pass' and p.reviewer_id is distinct from creator) then return false; end if;
  return true;
end $$;
revoke all on function public.edu_audio_evidence_ok(bigint, text, text, text, int, text, text) from public, anon;

-- 2 ----------------------------------------------------------------------------------------------------------
alter table public.edu_audio_publications add column if not exists public_copy_removed_at timestamptz;
create or replace function public.edu_audio_publications_guard() returns trigger language plpgsql as $$
declare t public.edu_audio_tracks;
begin
  if tg_op = 'DELETE' then raise exception 'edu_audio: publications are kept; withdraw instead'; end if;
  if tg_op = 'UPDATE' then
    if new.public_path is distinct from old.public_path or new.audio_sha256 is distinct from old.audio_sha256 or new.version is distinct from old.version
       or new.published_by is distinct from old.published_by or new.published_at is distinct from old.published_at then
      raise exception 'edu_audio: a publication record is immutable except for withdrawal';
    end if;
    -- withdrawal fields can be set once; after withdrawal only the removal time of the public copy can be added, once
    if old.withdrawn_at is not null and (new.withdrawn_at is distinct from old.withdrawn_at or new.withdrawn_by is distinct from old.withdrawn_by or new.withdraw_reason is distinct from old.withdraw_reason) then
      raise exception 'edu_audio: a withdrawal cannot be changed';
    end if;
    if old.public_copy_removed_at is not null and new.public_copy_removed_at is distinct from old.public_copy_removed_at then
      raise exception 'edu_audio: removal time is fixed';
    end if;
    if new.public_copy_removed_at is not null and new.withdrawn_at is null then
      raise exception 'edu_audio: only a withdrawn publication loses its public copy';
    end if;
    return new;
  end if;
  select * into t from public.edu_audio_tracks where book_id = new.book_id and track_id = new.track_id and speed = new.speed and version = new.version;
  if t.state is distinct from 'approved' then raise exception 'edu_audio: only an approved version can be published'; end if;
  if t.audio_sha256 is distinct from new.audio_sha256 then raise exception 'edu_audio: published checksum differs from the approved audio'; end if;
  return new;
end $$;

-- 3 ----------------------------------------------------------------------------------------------------------
create table if not exists public.speech_usage_events (
  id bigserial primary key,
  at timestamptz not null default now(),
  user_id uuid,
  kind text not null check (kind in ('generation', 'playback_cached', 'storage_write', 'transcription')),
  provider text not null default '',
  model text not null default '',
  scope text,
  units numeric not null check (units >= 0),
  unit text not null check (unit in ('characters', 'audio_seconds', 'bytes', 'requests')),
  credits_charged boolean not null
);
create index if not exists speech_usage_events_user_at on public.speech_usage_events(user_id, at);
alter table public.speech_usage_events enable row level security;
drop policy if exists speech_usage_events_admin_read on public.speech_usage_events;
create policy speech_usage_events_admin_read on public.speech_usage_events for select to authenticated using (public.has_role(auth.uid(), 'admin'));
drop trigger if exists speech_usage_events_append_only on public.speech_usage_events;
create trigger speech_usage_events_append_only before update or delete on public.speech_usage_events for each row execute function public.edu_audio_block_review_edits();
-- a cached playback never charges credits (author policy v0.9)
alter table public.speech_usage_events drop constraint if exists speech_usage_cached_free;
alter table public.speech_usage_events add constraint speech_usage_cached_free check (kind <> 'playback_cached' or credits_charged = false);
