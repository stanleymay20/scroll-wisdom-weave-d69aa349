-- v0.8 Audio Production Studio: generic books, chapters, tracks, script versions, characters, generation queue,
-- human recordings with rights records, publishing with stable links, audit trail and reporting.
-- Additive. No destructive statements. Reads are admin-only; writes go through the edu-audio edge function
-- (service role) or through the SECURITY DEFINER functions below, which check auth.uid() and the admin role.

-- 1 · Track ids for any book (the v0.5 pattern only fitted Complete German Mastery)
alter table public.edu_audio_tracks drop constraint if exists edu_audio_tracks_track_id_check;
alter table public.edu_audio_tracks add constraint edu_audio_tracks_track_id_check check (track_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
alter table public.edu_audio_tracks add column if not exists source text not null default 'synthetic';
alter table public.edu_audio_tracks drop constraint if exists edu_audio_tracks_source_check;
alter table public.edu_audio_tracks add constraint edu_audio_tracks_source_check check (source in ('synthetic','human'));
alter table public.edu_audio_tracks add column if not exists script_version int;
alter table public.edu_audio_tracks add column if not exists duration_ms int check (duration_ms is null or duration_ms > 0);

-- 2 · Catalogue
create table if not exists public.edu_audio_books (
  book_id text primary key check (book_id ~ '^[A-Za-z0-9-]{1,64}$'),
  title text not null check (length(trim(title)) > 0),
  language text not null check (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  edition text not null default '1',
  platform_book_id uuid,              -- optional link to public.books (no FK: the studio may hold books not yet in the catalogue)
  created_by uuid,
  created_at timestamptz not null default now()
);
create table if not exists public.edu_audio_chapters (
  book_id text not null references public.edu_audio_books(book_id),
  chapter_id text not null check (chapter_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  position int not null check (position >= 0),
  title text not null,
  primary key (book_id, chapter_id)
);
create table if not exists public.edu_audio_track_meta (
  book_id text not null references public.edu_audio_books(book_id),
  track_id text not null check (track_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  chapter_id text,
  title text not null default '',
  purpose text not null default 'practice' check (purpose in ('practice','exam')),
  -- v0.8 author decision: one recorded instance; repetition is done by the player or by the teacher
  repetition_policy text not null default 'single_instance_learner_replay'
    check (repetition_policy in ('single_instance_learner_replay','single_instance_teacher_plays_twice','single_instance_teacher_plays_once')),
  stable_slug text not null unique check (stable_slug ~ '^[a-z0-9][a-z0-9-]{2,80}$'),
  created_at timestamptz not null default now(),
  primary key (book_id, track_id),
  foreign key (book_id, chapter_id) references public.edu_audio_chapters(book_id, chapter_id)
);
-- an exam recording must not be left to the learner's replay button
alter table public.edu_audio_track_meta drop constraint if exists edu_audio_exam_policy;
alter table public.edu_audio_track_meta add constraint edu_audio_exam_policy check (purpose <> 'exam' or repetition_policy <> 'single_instance_learner_replay');

create table if not exists public.edu_audio_characters (
  book_id text not null references public.edu_audio_books(book_id),
  name text not null check (length(trim(name)) between 1 and 60),
  language text not null,
  provider text not null check (provider in ('openai','elevenlabs','human','browser')),
  voice_id text not null default '',
  voice_label text not null default '',
  description text not null default '',
  updated_at timestamptz not null default now(),
  primary key (book_id, name)
);

-- 3 · Script versions (append-only); every generated or recorded take names the script version it renders
create table if not exists public.edu_audio_scripts (
  book_id text not null, track_id text not null, version int not null check (version >= 1),
  script text not null check (length(script) between 1 and 20000),
  text_sha256 text not null check (text_sha256 ~ '^[0-9a-f]{64}$'),
  source_ref text not null default '',
  imported_by uuid,
  created_at timestamptz not null default now(),
  primary key (book_id, track_id, version),
  foreign key (book_id, track_id) references public.edu_audio_track_meta(book_id, track_id)
);
drop trigger if exists edu_audio_scripts_append_only on public.edu_audio_scripts;
create trigger edu_audio_scripts_append_only before update or delete on public.edu_audio_scripts for each row execute function public.edu_audio_block_review_edits();

-- 4 · Rights of a human recording (per take)
create table if not exists public.edu_audio_recording_rights (
  id bigserial primary key,
  book_id text not null, track_id text not null, speed text not null, version int not null,
  performer text not null check (length(trim(performer)) > 0),
  rights_holder text not null check (length(trim(rights_holder)) > 0),
  licence text not null check (length(trim(licence)) > 0),
  consent_reference text not null check (length(trim(consent_reference)) > 0),
  territory text not null default 'worldwide',
  expires_on date,
  recorded_by uuid,
  created_at timestamptz not null default now(),
  unique (book_id, track_id, speed, version),
  foreign key (book_id, track_id, speed, version) references public.edu_audio_tracks(book_id, track_id, speed, version)
);
drop trigger if exists edu_audio_recording_rights_append_only on public.edu_audio_recording_rights;
create trigger edu_audio_recording_rights_append_only before update or delete on public.edu_audio_recording_rights for each row execute function public.edu_audio_block_review_edits();

-- 5 · Generation queue
create table if not exists public.edu_audio_jobs (
  id uuid primary key default gen_random_uuid(),
  book_id text not null, track_id text not null, script_version int not null,
  speeds text[] not null check (speeds <@ array['normal','slow']::text[] and cardinality(speeds) between 1 and 2),
  model_key text not null, voice_map jsonb not null, budget_id uuid,
  status text not null default 'queued' check (status in ('queued','running','done','failed','uncertain','cancelled')),
  progress int not null default 0 check (progress between 0 and 100),
  estimate_eur numeric(10,4),
  result jsonb, error text,
  attempts int not null default 0,
  created_by uuid not null,
  created_at timestamptz not null default now(), started_at timestamptz, finished_at timestamptz,
  foreign key (book_id, track_id, script_version) references public.edu_audio_scripts(book_id, track_id, version)
);
-- duplicate request: the same script version and model cannot be queued twice while one is open
create unique index if not exists edu_audio_jobs_one_open on public.edu_audio_jobs (book_id, track_id, script_version, model_key) where status in ('queued','running');

-- claim the oldest queued job; SKIP LOCKED lets two workers run without taking the same job
create or replace function public.edu_audio_claim_job()
returns setof public.edu_audio_jobs language plpgsql security definer set search_path = public as $$
begin
  return query
  update public.edu_audio_jobs j set status = 'running', started_at = now(), attempts = j.attempts + 1, progress = 0
   where j.id = (select id from public.edu_audio_jobs where status = 'queued' order by created_at for update skip locked limit 1)
  returning j.*;
end $$;

-- a job left 'running' (worker died) becomes 'uncertain', never silently re-run: money may have been spent
create or replace function public.edu_audio_jobs_mark_stale(_minutes int default 15)
returns int language sql security definer set search_path = public as $$
  with s as (update public.edu_audio_jobs set status = 'uncertain', error = coalesce(error,'') || ' worker stopped while running', finished_at = now()
             where status = 'running' and started_at < now() - make_interval(mins => greatest(_minutes, 5)) returning 1)
  select count(*)::int from s;
$$;

-- 6 · Review steps that were missing in v0.7: submit for review, reject, supersede
create or replace function public.edu_audio_submit_for_review(_book text, _track text, _speed text, _version int)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  update public.edu_audio_tracks set state = 'in_review' where book_id = _book and track_id = _track and speed = _speed and version = _version and state = 'generated';
  if not found then raise exception 'edu_audio: only a generated version can go to review'; end if;
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note) values (_book, _track, _speed, _version, 'generated', 'in_review', uid::text, null);
end $$;

create or replace function public.edu_audio_reject(_book text, _track text, _speed text, _version int, _reason text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); s text;
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  if _reason is null or length(trim(_reason)) < 5 then raise exception 'edu_audio: a rejection needs a reason'; end if;
  select state into s from public.edu_audio_tracks where book_id = _book and track_id = _track and speed = _speed and version = _version for update;
  if s is null or s not in ('generated','in_review') then raise exception 'edu_audio: cannot reject a version in state %', coalesce(s,'missing'); end if;
  update public.edu_audio_tracks set state = 'rejected', note = _reason, reviewer = uid::text, reviewer_id = uid, reviewed_at = now()
   where book_id = _book and track_id = _track and speed = _speed and version = _version;
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note) values (_book, _track, _speed, _version, s, 'rejected', uid::text, _reason);
end $$;

-- human recordings and synthetic takes need a rights record before approval
create or replace function public.edu_audio_rights_ok(_book text, _track text, _speed text, _version int)
returns boolean language sql stable security definer set search_path = public as $$
  select case t.source
    when 'human' then exists (select 1 from public.edu_audio_recording_rights r where r.book_id = t.book_id and r.track_id = t.track_id and r.speed = t.speed and r.version = t.version and (r.expires_on is null or r.expires_on >= current_date))
    else t.rights_id is not null end
  from public.edu_audio_tracks t where t.book_id = _book and t.track_id = _track and t.speed = _speed and t.version = _version;
$$;

-- re-create approval with the rights check (signature unchanged)
create or replace function public.edu_audio_approve(_book text, _track text, _speed text, _version int, _verification_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); t public.edu_audio_tracks;
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  select * into t from public.edu_audio_tracks where book_id = _book and track_id = _track and speed = _speed and version = _version for update;
  if not found then raise exception 'edu_audio: version missing'; end if;
  if t.state <> 'in_review' then raise exception 'edu_audio: version is %, not in_review', t.state; end if;
  if t.created_by = uid then raise exception 'edu_audio: the generator cannot approve their own take'; end if;
  if not coalesce(public.edu_audio_rights_ok(_book, _track, _speed, _version), false) then raise exception 'edu_audio: no valid rights record for this take'; end if;
  perform set_config('edu_audio.approving', 'on', true);
  update public.edu_audio_tracks set state = 'approved', reviewer = uid::text, reviewer_id = uid, reviewed_at = now(), approved_verification_id = _verification_id
   where book_id = _book and track_id = _track and speed = _speed and version = _version;
  perform set_config('edu_audio.approving', 'off', true);
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note)
    values (_book, _track, _speed, _version, 'in_review', 'approved', uid::text, 'verification ' || _verification_id);
end $$;

-- 7 · Publishing: only approved versions, stored copies (playback never depends on a speech provider)
create table if not exists public.edu_audio_publications (
  id bigserial primary key,
  book_id text not null, track_id text not null, speed text not null, version int not null,
  public_path text not null check (public_path ~ '^[A-Za-z0-9/_.-]+\.(mp3|wav)$'),
  audio_sha256 text not null check (audio_sha256 ~ '^[0-9a-f]{64}$'),
  published_by uuid not null,
  published_at timestamptz not null default now(),
  withdrawn_at timestamptz, withdrawn_by uuid, withdraw_reason text,
  foreign key (book_id, track_id, speed, version) references public.edu_audio_tracks(book_id, track_id, speed, version)
);
create unique index if not exists edu_audio_publications_one_live on public.edu_audio_publications (book_id, track_id, speed) where withdrawn_at is null;

create or replace function public.edu_audio_publications_guard() returns trigger language plpgsql as $$
declare t public.edu_audio_tracks;
begin
  if tg_op = 'DELETE' then raise exception 'edu_audio: publications are kept; withdraw instead'; end if;
  if tg_op = 'UPDATE' then
    if new.public_path is distinct from old.public_path or new.audio_sha256 is distinct from old.audio_sha256 or new.version is distinct from old.version
       or (old.withdrawn_at is not null) then raise exception 'edu_audio: a publication record is immutable except for withdrawal'; end if;
    return new;
  end if;
  select * into t from public.edu_audio_tracks where book_id = new.book_id and track_id = new.track_id and speed = new.speed and version = new.version;
  if t.state is distinct from 'approved' then raise exception 'edu_audio: only an approved version can be published'; end if;
  if t.audio_sha256 is distinct from new.audio_sha256 then raise exception 'edu_audio: published checksum differs from the approved audio'; end if;
  return new;
end $$;
drop trigger if exists edu_audio_publications_guard on public.edu_audio_publications;
create trigger edu_audio_publications_guard before insert or update or delete on public.edu_audio_publications for each row execute function public.edu_audio_publications_guard();

create or replace function public.edu_audio_withdraw(_book text, _track text, _speed text, _reason text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.has_role(uid, 'admin') then raise exception 'edu_audio: not authorised'; end if;
  if _reason is null or length(trim(_reason)) < 5 then raise exception 'edu_audio: a withdrawal needs a reason'; end if;
  update public.edu_audio_publications set withdrawn_at = now(), withdrawn_by = uid, withdraw_reason = _reason
   where book_id = _book and track_id = _track and speed = _speed and withdrawn_at is null;
  if not found then raise exception 'edu_audio: nothing published'; end if;
end $$;

-- public lookup for a stable link / QR code: returns only live publications, nothing about drafts
create or replace function public.edu_audio_public_lookup(_slug text)
returns table (title text, speed text, public_path text, audio_sha256 text, published_at timestamptz, repetition_policy text, purpose text)
language sql stable security definer set search_path = public as $$
  select m.title, p.speed, p.public_path, p.audio_sha256, p.published_at, m.repetition_policy, m.purpose
    from public.edu_audio_track_meta m
    join public.edu_audio_publications p on p.book_id = m.book_id and p.track_id = m.track_id and p.withdrawn_at is null
   where m.stable_slug = _slug
   order by p.speed;
$$;

-- 8 · Audit trail (append-only), written by triggers
create table if not exists public.edu_audio_audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor uuid,
  entity text not null,
  action text not null,
  book_id text, track_id text,
  details jsonb not null default '{}'::jsonb
);
drop trigger if exists edu_audio_audit_append_only on public.edu_audio_audit;
create trigger edu_audio_audit_append_only before update or delete on public.edu_audio_audit for each row execute function public.edu_audio_block_review_edits();

create or replace function public.edu_audio_audit_row() returns trigger language plpgsql security definer set search_path = public as $$
declare r jsonb := to_jsonb(coalesce(new, old)); d jsonb;
begin
  d := r - 'script' - 'discrepancies' - 'voice_map' - 'result';
  if tg_op = 'UPDATE' and tg_table_name = 'edu_audio_tracks' then d := d || jsonb_build_object('from_state', to_jsonb(old)->>'state'); end if;
  insert into public.edu_audio_audit(actor, entity, action, book_id, track_id, details)
  values (auth.uid(), tg_table_name, lower(tg_op), r->>'book_id', r->>'track_id', d);
  return coalesce(new, old);
end $$;
do $$ declare t text; begin
  foreach t in array array['edu_audio_books','edu_audio_chapters','edu_audio_track_meta','edu_audio_characters','edu_audio_scripts','edu_audio_tracks',
                           'edu_audio_reviews','edu_audio_verifications','edu_audio_adjudications','edu_audio_pronunciation_reviews',
                           'edu_audio_recording_rights','edu_audio_jobs','edu_audio_publications'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_audit', t);
    execute format('create trigger %I after insert or update on public.%I for each row execute function public.edu_audio_audit_row()', t || '_audit', t);
  end loop;
end $$;

-- 9 · Administrative report
create or replace view public.edu_audio_report with (security_invoker = true) as
  select b.book_id, b.title, b.language,
         (select count(*) from public.edu_audio_track_meta m where m.book_id = b.book_id) as tracks,
         (select count(*) from public.edu_audio_tracks t where t.book_id = b.book_id and t.state = 'approved') as approved_versions,
         (select count(*) from public.edu_audio_tracks t where t.book_id = b.book_id and t.state = 'in_review') as in_review,
         (select count(*) from public.edu_audio_tracks t where t.book_id = b.book_id and t.state = 'rejected') as rejected,
         (select count(*) from public.edu_audio_publications p where p.book_id = b.book_id and p.withdrawn_at is null) as published,
         (select count(*) from public.edu_audio_jobs j where j.book_id = b.book_id and j.status = 'uncertain') as jobs_uncertain
    from public.edu_audio_books b;

-- 10 · Access: admins read; nobody else reads or writes directly
do $$ declare t text; begin
  foreach t in array array['edu_audio_books','edu_audio_chapters','edu_audio_track_meta','edu_audio_characters','edu_audio_scripts',
                           'edu_audio_recording_rights','edu_audio_jobs','edu_audio_publications','edu_audio_audit'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_admin_read', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.has_role(auth.uid(), ''admin''))', t || '_admin_read', t);
  end loop;
end $$;

insert into storage.buckets (id, name, public) values ('edu-audio-published', 'edu-audio-published', true) on conflict (id) do nothing;

revoke all on function public.edu_audio_claim_job(), public.edu_audio_jobs_mark_stale(int) from public, anon, authenticated;
grant execute on function public.edu_audio_claim_job(), public.edu_audio_jobs_mark_stale(int) to service_role;
revoke all on function public.edu_audio_submit_for_review(text,text,text,int), public.edu_audio_reject(text,text,text,int,text),
  public.edu_audio_withdraw(text,text,text,text), public.edu_audio_rights_ok(text,text,text,int) from public, anon;
grant execute on function public.edu_audio_submit_for_review(text,text,text,int), public.edu_audio_reject(text,text,text,int,text),
  public.edu_audio_withdraw(text,text,text,text) to authenticated;
grant execute on function public.edu_audio_public_lookup(text) to anon, authenticated;
