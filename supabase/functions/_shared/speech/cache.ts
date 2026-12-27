/**
 * Narration cache (A1.11). Privacy rules:
 *  - only the "narration" use case is cacheable (book text the caller is already entitled to read);
 *    tutoring replies and anything a user typed are never cached;
 *  - every entry is scoped to its content owner ("book:<uuid>"); the scope is part of the key, so two users can
 *    never share an entry unless they read the same book, and the edge function checks entitlement to the book
 *    BEFORE it looks in the cache;
 *  - entries live in a private bucket and a table without client-facing RLS policies (service role only); the
 *    caller receives a short-lived signed URL, never the bucket path;
 *  - entries expire (default 30 days); expired entries are never served. purgeNarrationCache() removes expired
 *    entries, or every entry of one book, objects first and rows second.
 *  - v0.8: the key also carries the book's content version, so an edited book never serves old audio; a database
 *    trigger expires a book's entries when it is unpublished, edited or deleted (migration 20261228100000), and
 *    purgeNarrationCache() later removes the expired objects. Access to the book is checked with the CALLER'S token
 *    against the books table's own row-level security (bookReadableByCaller), never re-implemented here.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
export type CacheScope = `book:${string}`;
const SCOPE = /^book:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class CachePolicyError extends Error { constructor(public code: string, m: string) { super(m); } }

export function assertCacheable(useCase: string, scope: string, text: string): void {
  if (useCase !== "narration") throw new CachePolicyError("not_cacheable", `${useCase} is never cached`);
  if (!SCOPE.test(scope)) throw new CachePolicyError("bad_scope", "cache scope must be book:<uuid>");
  if (!text.trim() || text.length > 5000) throw new CachePolicyError("bad_text", "text empty or too long to cache");
}

export async function narrationCacheKey(p: { scope: CacheScope; contentVersion?: string; provider: string; model: string; voice: string; speed: number; lang: string; text: string }): Promise<string> {
  const s = [p.scope, p.contentVersion ?? "", p.provider, p.model, p.voice, p.speed.toFixed(2), p.lang, p.text.normalize("NFC")].join("\u241f");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface CacheEntry { key: string; scope: CacheScope; path: string; contentType: string; audioSha256: string; bytes: number; expiresAt: string }
export interface CacheStore {
  find(key: string, scope: CacheScope, now: string): Promise<CacheEntry | null>;
  put(e: CacheEntry, audio: Uint8Array): Promise<void>;
  signedUrl(path: string, ttlSeconds: number): Promise<string>;
  read?(path: string): Promise<Uint8Array | null>;
}

export const CACHE_TTL_DAYS = 30;
export const SIGNED_URL_SECONDS = 300;

/** Cache-through: returns a signed URL for a hit, otherwise generates, validates, stores and returns. */
export async function cachedNarration(store: CacheStore, args: { useCase: string; scope: CacheScope; contentVersion?: string; provider: string; model: string; voice: string; speed: number; lang: string; text: string; now: string },
  generate: () => Promise<{ audio: Uint8Array; contentType: string; audioSha256: string }>): Promise<{ hit: boolean; url: string; contentType: string }> {
  assertCacheable(args.useCase, args.scope, args.text);
  const key = await narrationCacheKey(args);
  const hit = await store.find(key, args.scope, args.now);
  if (hit && hit.scope === args.scope && hit.expiresAt > args.now) return { hit: true, url: await store.signedUrl(hit.path, SIGNED_URL_SECONDS), contentType: hit.contentType };
  const g = await generate();
  const ext = g.contentType === "audio/wav" ? "wav" : "mp3";
  const path = `${args.scope.replace(":", "/")}/${key}.${ext}`;
  const expires = new Date(Date.parse(args.now) + CACHE_TTL_DAYS * 864e5).toISOString();
  await store.put({ key, scope: args.scope, path, contentType: g.contentType, audioSha256: g.audioSha256, bytes: g.audio.length, expiresAt: expires }, g.audio);
  return { hit: false, url: await store.signedUrl(path, SIGNED_URL_SECONDS), contentType: g.contentType };
}

/** Supabase implementation (service-role client only). */
export function supabaseCacheStore(sb: SupabaseClient): CacheStore & { read(path: string): Promise<Uint8Array | null> } {
  return {
    async find(key, scope, now) {
      const { data } = await sb.from("speech_cache").select("*").eq("cache_key", key).eq("scope", scope).gt("expires_at", now).maybeSingle();
      return data ? { key: data.cache_key, scope: data.scope, path: data.storage_path, contentType: data.content_type, audioSha256: data.audio_sha256, bytes: data.bytes, expiresAt: data.expires_at } : null;
    },
    async put(e, audio) {
      const up = await sb.storage.from("speech-cache").upload(e.path, audio, { contentType: e.contentType, upsert: true });
      if (up.error) throw up.error;
      const ins = await sb.from("speech_cache").upsert({ cache_key: e.key, scope: e.scope, storage_path: e.path, content_type: e.contentType, audio_sha256: e.audioSha256, bytes: e.bytes, expires_at: e.expiresAt });
      if (ins.error) { await sb.storage.from("speech-cache").remove([e.path]); throw ins.error; }
    },
    async read(path) {
      const { data, error } = await sb.storage.from("speech-cache").download(path);
      if (error || !data) return null;
      return new Uint8Array(await data.arrayBuffer());
    },
    async signedUrl(path, ttl) {
      const { data, error } = await sb.storage.from("speech-cache").createSignedUrl(path, ttl);
      if (error || !data?.signedUrl) throw error ?? new Error("signed_url_failed");
      return data.signedUrl;
    },
  };
}

/** Remove expired entries, or all entries of one book scope. Storage objects go first, then the rows, so a failure
 * never leaves a row pointing at nothing that could be served (rows are re-checked on read anyway). Service role. */
export async function purgeNarrationCache(sb: SupabaseClient, opts: { scope?: CacheScope; now: string; batch?: number }): Promise<{ removed: number }> {
  if (opts.scope !== undefined && !SCOPE.test(opts.scope)) throw new CachePolicyError("bad_scope", "scope must be book:<uuid>");
  const batch = Math.min(Math.max(opts.batch ?? 500, 1), 1000);
  let removed = 0;
  for (;;) {
    let q = sb.from("speech_cache").select("cache_key, storage_path").limit(batch);
    q = opts.scope ? q.eq("scope", opts.scope) : q.lt("expires_at", opts.now);
    const { data, error } = await q;
    if (error) throw error;
    if (!data?.length) return { removed };
    const rm = await sb.storage.from("speech-cache").remove(data.map((r: { storage_path: string }) => r.storage_path));
    if (rm.error) throw rm.error;
    const del = await sb.from("speech_cache").delete().in("cache_key", data.map((r: { cache_key: string }) => r.cache_key));
    if (del.error) throw del.error;
    removed += data.length;
    if (data.length < batch) return { removed };
  }
}

/** v0.8: serve-through variant that returns the bytes (the existing players expect base64 audio, not a URL).
 * A stored object whose checksum no longer matches its row is treated as a miss and regenerated. */
export async function cachedNarrationBytes(store: CacheStore & { read(path: string): Promise<Uint8Array | null> },
  args: { useCase: string; scope: CacheScope; contentVersion: string; provider: string; model: string; voice: string; speed: number; lang: string; text: string; now: string },
  generate: () => Promise<{ audio: Uint8Array; contentType: string; audioSha256: string }>,
  sha256: (b: Uint8Array) => Promise<string>): Promise<{ hit: boolean; audio: Uint8Array; contentType: string }> {
  assertCacheable(args.useCase, args.scope, args.text);
  if (!args.contentVersion) throw new CachePolicyError("no_version", "a content version is required for caching");
  const key = await narrationCacheKey(args);
  const hit = await store.find(key, args.scope, args.now);
  if (hit && hit.scope === args.scope && hit.expiresAt > args.now) {
    const bytes = await store.read(hit.path);
    if (bytes && await sha256(bytes) === hit.audioSha256) return { hit: true, audio: bytes, contentType: hit.contentType };
  }
  const g = await generate();
  const ext = g.contentType === "audio/wav" ? "wav" : "mp3";
  const path = `${args.scope.replace(":", "/")}/${key}.${ext}`;
  const expires = new Date(Date.parse(args.now) + CACHE_TTL_DAYS * 864e5).toISOString();
  try { await store.put({ key, scope: args.scope, path, contentType: g.contentType, audioSha256: g.audioSha256, bytes: g.audio.length, expiresAt: expires }, g.audio); }
  catch (e) { console.warn("[speech-cache] store failed; serving uncached audio", (e as Error)?.message); } // a cache failure never fails playback
  return { hit: false, audio: g.audio, contentType: g.contentType };
}

/** Checks that the CALLER may read the book, using their own token so the books table's RLS decides. Returns the
 * content version (source hash, else last update) or null when the caller cannot see the book. */
export async function bookReadableByCaller(callerClient: SupabaseClient, bookId: string): Promise<string | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(bookId)) return null;
  const { data, error } = await callerClient.from("books").select("id, source_content_hash, updated_at").eq("id", bookId).maybeSingle();
  if (error || !data) return null;
  return String(data.source_content_hash ?? data.updated_at ?? "");
}
