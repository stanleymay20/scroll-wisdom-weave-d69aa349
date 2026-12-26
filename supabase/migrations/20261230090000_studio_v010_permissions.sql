-- v0.10 Audio Studio permissions: organisation- and book-scoped roles instead of "platform admin does everything".
-- Roles: publisher · audio_producer · linguistic_reviewer · audio_reviewer · publication_approver.
-- Platform admins manage grants and may withdraw in an emergency; they approve only if they ALSO hold an explicit
-- publication_approver grant. External reviewers receive a scoped grant, never the platform admin role.
-- Additive except that the workflow functions are re-created with role checks (same signatures).

alter table public.edu_audio_books add column if not exists organization_id uuid;

create table if not exists public.edu_audio_grants (
  id bigserial primary key,
  organization_id uuid not null,
  book_id text references public.edu_audio_books(book_id),          -- null = every book of the organisation
  user_id uuid not null,
  role text not null check (role in ('publisher','audio_producer','linguistic_reviewer','audio_reviewer','publication_approver')),
  granted_by uuid not null,
  granted_at timestamptz not null default now(),
  revoked_at timestamptz, revoked_by uuid,
  note text not null default ''
);
create unique index if not exists edu_audio_grants_one_active on public.edu_audio_grants (organization_id, coalesce(book_id, '*'), user_id, role) where revoked_at is null;
alter table public.edu_audio_grants enable row level security;
-- a user sees their own grants; platform admins see all. Writes only through the functions below.
create policy edu_audio_grants_read on public.edu_audio_grants for select to authenticated
  using (user_id = auth.uid() or public.has_role(auth.uid(), 'admin'));
create or replace function public.edu_audio_grants_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'edu_audio: grants are kept; revoke instead'; end if;
  if tg_op = 'UPDATE' and (new.user_id, new.role, new.organization_id, new.book_id, new.granted_by, new.granted_at)
     is distinct from (old.user_id, old.role, old.organization_id, old.book_id, old.granted_by, old.granted_at) then
    raise exception 'edu_audio: a grant can only be revoked'; end if;
  if tg_op = 'UPDATE' and old.revoked_at is not null then raise exception 'edu_audio: grant already revoked'; end if;
  return new;
end $$;
drop trigger if exists edu_audio_grants_guard on public.edu_audio_grants;
create trigger edu_audio_grants_guard before update or delete on public.edu_audio_grants for each row execute function public.edu_audio_grants_guard();

-- does _uid hold _role for _book (directly or through an organisation-wide grant)?
create or replace function public.edu_audio_can(_uid uuid, _book text, _role text) returns boolean
language sql stable security definer set search_path = public as $$
  select _uid is not null and exists (
    select 1 from public.edu_audio_grants g join public.edu_audio_books b on b.organization_id = g.organization_id
     where b.book_id = _book and g.user_id = _uid and g.role = _role and g.revoked_at is null
       and (g.book_id is null or g.book_id = _book))
$$;
revoke all on function public.edu_audio_can(uuid, text, text) from public, anon;
grant execute on function public.edu_audio_can(uuid, text, text) to authenticated, service_role;

-- granting: platform admins grant any role; an organisation's publisher grants the non-publisher roles in that organisation
create or replace function public.edu_audio_grant(_org uuid, _book text, _user uuid, _role text, _note text default '')
returns bigint language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); gid bigint;
begin
  if uid is null then raise exception 'edu_audio: not authorised'; end if;
  if not public.has_role(uid, 'admin') then
    if _role = 'publisher' or not exists (select 1 from public.edu_audio_grants g where g.user_id = uid and g.organization_id = _org
        and g.role = 'publisher' and g.revoked_at is null and g.book_id is null) then
      raise exception 'edu_audio: not authorised to grant %', _role; end if;
  end if;
  if _user = uid then raise exception 'edu_audio: nobody grants a role to themselves'; end if;
  insert into public.edu_audio_grants(organization_id, book_id, user_id, role, granted_by, note) values (_org, _book, _user, _role, uid, coalesce(_note,''))
    returning id into gid;
  return gid;
end $$;
create or replace function public.edu_audio_revoke(_grant bigint) returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); g public.edu_audio_grants;
begin
  select * into g from public.edu_audio_grants where id = _grant;
  if not found then raise exception 'edu_audio: grant missing'; end if;
  if uid is null or not (public.has_role(uid, 'admin') or exists (select 1 from public.edu_audio_grants p where p.user_id = uid and p.organization_id = g.organization_id
      and p.role = 'publisher' and p.revoked_at is null and p.book_id is null and g.role <> 'publisher')) then
    raise exception 'edu_audio: not authorised'; end if;
  update public.edu_audio_grants set revoked_at = now(), revoked_by = uid where id = _grant;
end $$;
revoke all on function public.edu_audio_grant(uuid, text, uuid, text, text), public.edu_audio_revoke(bigint) from public, anon;
grant execute on function public.edu_audio_grant(uuid, text, uuid, text, text), public.edu_audio_revoke(bigint) to authenticated;

-- workflow functions with role checks (signatures unchanged) ------------------------------------------------
create or replace function public.edu_audio_submit_for_review(_book text, _track text, _speed text, _version int)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if not public.edu_audio_can(uid, _book, 'audio_producer') then raise exception 'edu_audio: not authorised'; end if;
  update public.edu_audio_tracks set state = 'in_review' where book_id = _book and track_id = _track and speed = _speed and version = _version and state = 'generated';
  if not found then raise exception 'edu_audio: only a generated version can go to review'; end if;
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note) values (_book, _track, _speed, _version, 'generated', 'in_review', uid::text, null);
end $$;

create or replace function public.edu_audio_review_pronunciation(_verification_id bigint, _verdict text, _notes text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); v public.edu_audio_verifications;
begin
  select * into v from public.edu_audio_verifications where id = _verification_id;
  if not found then raise exception 'edu_audio: verification missing'; end if;
  if not public.edu_audio_can(uid, v.book_id, 'audio_reviewer') then raise exception 'edu_audio: not authorised'; end if;
  insert into public.edu_audio_pronunciation_reviews(verification_id, reviewer_id, verdict, notes) values (_verification_id, uid, _verdict, coalesce(_notes,''));
end $$;

create or replace function public.edu_audio_adjudicate(_verification_id bigint, _index int, _decision text, _note text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); v public.edu_audio_verifications;
begin
  select * into v from public.edu_audio_verifications where id = _verification_id;
  if not found then raise exception 'edu_audio: verification missing'; end if;
  if not (public.edu_audio_can(uid, v.book_id, 'linguistic_reviewer') or public.edu_audio_can(uid, v.book_id, 'audio_reviewer')) then raise exception 'edu_audio: not authorised'; end if;
  if not exists (select 1 from jsonb_array_elements(v.discrepancies) d where (d->>'index')::int = _index) then raise exception 'edu_audio: no such discrepancy'; end if;
  insert into public.edu_audio_adjudications(verification_id, discrepancy_index, decision, reviewer_id, note) values (_verification_id, _index, _decision, uid, _note);
end $$;

create or replace function public.edu_audio_reject(_book text, _track text, _speed text, _version int, _reason text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); s text;
begin
  if not (public.edu_audio_can(uid, _book, 'audio_reviewer') or public.edu_audio_can(uid, _book, 'linguistic_reviewer') or public.edu_audio_can(uid, _book, 'publication_approver')) then
    raise exception 'edu_audio: not authorised'; end if;
  if _reason is null or length(trim(_reason)) < 5 then raise exception 'edu_audio: a rejection needs a reason'; end if;
  select state into s from public.edu_audio_tracks where book_id = _book and track_id = _track and speed = _speed and version = _version for update;
  if s is null or s not in ('generated','in_review') then raise exception 'edu_audio: cannot reject a version in state %', coalesce(s,'missing'); end if;
  update public.edu_audio_tracks set state = 'rejected', note = _reason, reviewer = uid::text, reviewer_id = uid, reviewed_at = now()
   where book_id = _book and track_id = _track and speed = _speed and version = _version;
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note) values (_book, _track, _speed, _version, s, 'rejected', uid::text, _reason);
end $$;

-- approval: publication_approver grant; not the creator; and (new) not the person who gave the pronunciation pass
create or replace function public.edu_audio_approve(_book text, _track text, _speed text, _version int, _verification_id bigint)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); t public.edu_audio_tracks;
begin
  if not public.edu_audio_can(uid, _book, 'publication_approver') then raise exception 'edu_audio: not authorised'; end if;
  select * into t from public.edu_audio_tracks where book_id = _book and track_id = _track and speed = _speed and version = _version for update;
  if not found then raise exception 'edu_audio: version missing'; end if;
  if t.state <> 'in_review' then raise exception 'edu_audio: version is %, not in_review', t.state; end if;
  if t.created_by = uid then raise exception 'edu_audio: the generator cannot approve their own take'; end if;
  if exists (select 1 from public.edu_audio_pronunciation_reviews p where p.verification_id = _verification_id and p.reviewer_id = uid) then
    raise exception 'edu_audio: the pronunciation reviewer cannot also approve'; end if;
  if not coalesce(public.edu_audio_rights_ok(_book, _track, _speed, _version), false) then raise exception 'edu_audio: no valid rights record for this take'; end if;
  perform set_config('edu_audio.approving', 'on', true);
  update public.edu_audio_tracks set state = 'approved', reviewer = uid::text, reviewer_id = uid, reviewed_at = now(), approved_verification_id = _verification_id
   where book_id = _book and track_id = _track and speed = _speed and version = _version;
  perform set_config('edu_audio.approving', 'off', true);
  insert into public.edu_audio_reviews(book_id, track_id, speed, version, from_state, to_state, reviewer, note)
    values (_book, _track, _speed, _version, 'in_review', 'approved', uid::text, 'verification ' || _verification_id);
end $$;

-- withdrawal: the book's publication_approver, or a platform admin (emergency)
create or replace function public.edu_audio_withdraw(_book text, _track text, _speed text, _reason text)
returns void language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not (public.edu_audio_can(uid, _book, 'publication_approver') or public.has_role(uid, 'admin')) then raise exception 'edu_audio: not authorised'; end if;
  if _reason is null or length(trim(_reason)) < 5 then raise exception 'edu_audio: a withdrawal needs a reason'; end if;
  update public.edu_audio_publications set withdrawn_at = now(), withdrawn_by = uid, withdraw_reason = _reason
   where book_id = _book and track_id = _track and speed = _speed and withdrawn_at is null;
  if not found then raise exception 'edu_audio: nothing published'; end if;
end $$;

-- reading: holders of any grant for a book may read that book's Studio rows (in addition to platform admins)
do $$ declare t text; begin
  foreach t in array array['edu_audio_tracks','edu_audio_scripts','edu_audio_track_meta','edu_audio_verifications'] loop
    execute format('drop policy if exists %I on public.%I', t || '_granted_read', t);
  end loop;
end $$;
create policy edu_audio_tracks_granted_read on public.edu_audio_tracks for select to authenticated using (
  exists (select 1 from public.edu_audio_grants g join public.edu_audio_books b on b.organization_id = g.organization_id
          where b.book_id = edu_audio_tracks.book_id and g.user_id = auth.uid() and g.revoked_at is null and (g.book_id is null or g.book_id = b.book_id)));
create policy edu_audio_scripts_granted_read on public.edu_audio_scripts for select to authenticated using (
  exists (select 1 from public.edu_audio_grants g join public.edu_audio_books b on b.organization_id = g.organization_id
          where b.book_id = edu_audio_scripts.book_id and g.user_id = auth.uid() and g.revoked_at is null and (g.book_id is null or g.book_id = b.book_id)));
create policy edu_audio_track_meta_granted_read on public.edu_audio_track_meta for select to authenticated using (
  exists (select 1 from public.edu_audio_grants g join public.edu_audio_books b on b.organization_id = g.organization_id
          where b.book_id = edu_audio_track_meta.book_id and g.user_id = auth.uid() and g.revoked_at is null and (g.book_id is null or g.book_id = b.book_id)));
create policy edu_audio_verifications_granted_read on public.edu_audio_verifications for select to authenticated using (
  exists (select 1 from public.edu_audio_grants g join public.edu_audio_books b on b.organization_id = g.organization_id
          where b.book_id = edu_audio_verifications.book_id and g.user_id = auth.uid() and g.revoked_at is null and (g.book_id is null or g.book_id = b.book_id)));

-- grants are audited like other Studio tables
drop trigger if exists edu_audio_grants_audit on public.edu_audio_grants;
create trigger edu_audio_grants_audit after insert or update on public.edu_audio_grants for each row execute function public.edu_audio_audit_row();
