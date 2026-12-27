-- v0.10 fix found by the staging permissions suite (run 01, tests 11-13): the grant-based read policies joined
-- edu_audio_books, whose own RLS is admin-only, so no grant holder could read anything. The check now runs in a
-- SECURITY DEFINER function. Also: a grant naming a book must name a book of the same organisation.
create or replace function public.edu_audio_can_read(_uid uuid, _book text) returns boolean
language sql stable security definer set search_path = public as $$
  -- only answers about the caller: nobody can probe another user's access
  select _uid is not null and _uid = auth.uid() and exists (
    select 1 from public.edu_audio_grants g join public.edu_audio_books b on b.organization_id = g.organization_id
     where b.book_id = _book and g.user_id = _uid and g.revoked_at is null and (g.book_id is null or g.book_id = _book))
$$;
revoke all on function public.edu_audio_can_read(uuid, text) from public, anon;
grant execute on function public.edu_audio_can_read(uuid, text) to authenticated, service_role;

drop policy if exists edu_audio_tracks_granted_read on public.edu_audio_tracks;
drop policy if exists edu_audio_scripts_granted_read on public.edu_audio_scripts;
drop policy if exists edu_audio_track_meta_granted_read on public.edu_audio_track_meta;
drop policy if exists edu_audio_verifications_granted_read on public.edu_audio_verifications;
drop policy if exists edu_audio_books_granted_read on public.edu_audio_books;
create policy edu_audio_tracks_granted_read on public.edu_audio_tracks for select to authenticated using (public.edu_audio_can_read(auth.uid(), book_id));
create policy edu_audio_scripts_granted_read on public.edu_audio_scripts for select to authenticated using (public.edu_audio_can_read(auth.uid(), book_id));
create policy edu_audio_track_meta_granted_read on public.edu_audio_track_meta for select to authenticated using (public.edu_audio_can_read(auth.uid(), book_id));
create policy edu_audio_verifications_granted_read on public.edu_audio_verifications for select to authenticated using (public.edu_audio_can_read(auth.uid(), book_id));
create policy edu_audio_books_granted_read on public.edu_audio_books for select to authenticated using (public.edu_audio_can_read(auth.uid(), book_id));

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
  if _book is not null and not exists (select 1 from public.edu_audio_books b where b.book_id = _book and b.organization_id = _org) then
    raise exception 'edu_audio: book % does not belong to this organisation', _book; end if;
  insert into public.edu_audio_grants(organization_id, book_id, user_id, role, granted_by, note) values (_org, _book, _user, _role, uid, coalesce(_note,''))
    returning id into gid;
  return gid;
end $$;
