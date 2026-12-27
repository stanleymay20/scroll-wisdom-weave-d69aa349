-- v0.8: narration-cache invalidation. Entries are keyed by book and content version, so an edited book already
-- misses; this trigger also expires a book's entries at once when the book is unpublished, moves to another
-- organisation, changes its source content, or is deleted. Expired entries are never served (expires_at > now() on
-- read) and purgeNarrationCache() removes their storage objects later. No rows are deleted here.
create or replace function public.speech_cache_expire_book() returns trigger language plpgsql security definer set search_path = public as $$
declare b uuid := coalesce(old.id, new.id);
begin
  if tg_op = 'DELETE'
     or (old.is_published is true and new.is_published is not true)
     or new.organization_id is distinct from old.organization_id
     or new.source_content_hash is distinct from old.source_content_hash
     or new.user_id is distinct from old.user_id then
    update public.speech_cache set expires_at = now() where scope = 'book:' || b::text and expires_at > now();
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists speech_cache_expire_book on public.books;
create trigger speech_cache_expire_book after update or delete on public.books for each row execute function public.speech_cache_expire_book();
revoke all on function public.speech_cache_expire_book() from public, anon, authenticated;
