/**
 * Audio Production Studio actions for edu-audio (v0.8). Every action runs only after index.ts has confirmed an
 * authenticated admin. Human decisions (submit, reject, adjudicate, pronunciation, approve, withdraw) are passed to
 * SECURITY DEFINER functions with the CALLER'S token, so the database binds them to auth.uid(); the service role is
 * used only for storage and for rows the database itself validates (scripts, uploads, jobs, publications).
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { sha256Hex } from "../_shared/edu-audio.ts";
import { AudioIntegrityError, sniff, validateAudio } from "../_shared/speech/audio.ts";
import { checkSlug, checkTrackId, ID_RE, MAX_UPLOAD_BYTES, publicPath, REPETITION_POLICIES, stableSlug } from "../_shared/audio-studio.ts";
import { enforceDurableRateLimit } from "../_shared/http.ts";

/** v0.9: durable per-admin limits. Paid or heavy actions have a tighter bucket. */
const HEAVY = new Set(["run_next", "publish", "upload_human"]);

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const str = (v: unknown, max = 500) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

// deno-lint-ignore no-explicit-any
type SB = any; // eslint-disable-line @typescript-eslint/no-explicit-any
// deno-lint-ignore no-explicit-any
type Generate = (sb: SB, userId: string, p: any) => Promise<Response>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A client that acts as the caller, so database functions see auth.uid() of the signed-in admin. */
function asCaller(auth: string): SB | null {
  const url = Deno.env.get("SUPABASE_URL"), anon = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anon) return null;
  return createClient(url, anon, { auth: { persistSession: false }, global: { headers: { Authorization: auth } } });
}
const b64decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// deno-lint-ignore no-explicit-any
export async function studioAction(action: string, b: any, sb: SB, userId: string, auth: string, generate: Generate): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const limited = await enforceDurableRateLimit(sb, HEAVY.has(action)
    ? { name: "edu-audio-heavy", key: userId, limit: 30, windowSec: 3600 }
    : { name: "edu-audio", key: userId, limit: 240, windowSec: 60 });
  if (limited) return limited;
  switch (action) {
    case "upsert_book": {
      if (!ID_RE.test(b.bookId ?? "") || !str(b.title, 300) || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(b.language ?? "")) return json({ error: "invalid_book" }, 422);
      const { error } = await sb.from("edu_audio_books").upsert({ book_id: b.bookId, title: b.title, language: b.language, edition: b.edition ?? "1", platform_book_id: b.platformBookId ?? null, created_by: userId }, { onConflict: "book_id" });
      return error ? json({ error: "save_failed", detail: error.message }, 400) : json({ ok: true });
    }
    case "upsert_chapter": {
      if (!ID_RE.test(b.bookId ?? "") || !checkTrackId(b.chapterId) || !str(b.title, 300)) return json({ error: "invalid_chapter" }, 422);
      const { error } = await sb.from("edu_audio_chapters").upsert({ book_id: b.bookId, chapter_id: b.chapterId, position: Number(b.position ?? 0), title: b.title }, { onConflict: "book_id,chapter_id" });
      return error ? json({ error: "save_failed", detail: error.message }, 400) : json({ ok: true });
    }
    case "upsert_character": {
      if (!ID_RE.test(b.bookId ?? "") || !str(b.name, 60) || !["openai", "elevenlabs", "human", "browser"].includes(b.provider)) return json({ error: "invalid_character" }, 422);
      const { error } = await sb.from("edu_audio_characters").upsert({ book_id: b.bookId, name: b.name, language: b.language ?? "de", provider: b.provider, voice_id: b.voiceId ?? "", voice_label: b.voiceLabel ?? "", description: b.description ?? "", updated_at: new Date().toISOString() }, { onConflict: "book_id,name" });
      return error ? json({ error: "save_failed", detail: error.message }, 400) : json({ ok: true });
    }
    case "import_script": {
      // A new script version is stored only when the text changed; the reference script is never edited in place.
      if (!ID_RE.test(b.bookId ?? "") || !checkTrackId(b.trackId) || typeof b.script !== "string" || !b.script.trim() || b.script.length > 20000) return json({ error: "invalid_script" }, 422);
      const policy = b.repetitionPolicy ?? "single_instance_learner_replay";
      if (!REPETITION_POLICIES.includes(policy)) return json({ error: "invalid_repetition_policy" }, 422);
      const slug = b.stableSlug ?? stableSlug(b.bookId, b.trackId);
      if (!checkSlug(slug)) return json({ error: "invalid_slug" }, 422);
      const { data: meta } = await sb.from("edu_audio_track_meta").select("book_id").eq("book_id", b.bookId).eq("track_id", b.trackId).maybeSingle();
      if (!meta) {
        const ins = await sb.from("edu_audio_track_meta").insert({ book_id: b.bookId, track_id: b.trackId, chapter_id: b.chapterId ?? null, title: b.title ?? "", purpose: b.purpose ?? "practice", repetition_policy: policy, stable_slug: slug });
        if (ins.error) return json({ error: "track_meta_failed", detail: ins.error.message }, 400); // e.g. exam + learner replay is refused by the database
      }
      const textSha256 = await sha256Hex(b.script);
      const { data: last } = await sb.from("edu_audio_scripts").select("version, text_sha256").eq("book_id", b.bookId).eq("track_id", b.trackId).order("version", { ascending: false }).limit(1).maybeSingle();
      if (last && last.text_sha256 === textSha256) return json({ unchanged: true, version: last.version, textSha256 });
      const version = (last?.version ?? 0) + 1;
      const { error } = await sb.from("edu_audio_scripts").insert({ book_id: b.bookId, track_id: b.trackId, version, script: b.script, text_sha256: textSha256, source_ref: String(b.sourceRef ?? "").slice(0, 300), imported_by: userId });
      if (error) return json({ error: error.code === "23505" ? "concurrent_import_retry" : "save_failed", detail: error.message }, error.code === "23505" ? 409 : 400);
      return json({ version, textSha256 });
    }
    case "enqueue": {
      const speeds = Array.isArray(b.speeds) && b.speeds.length ? b.speeds : ["normal", "slow"];
      if (!ID_RE.test(b.bookId ?? "") || !checkTrackId(b.trackId) || !Number.isInteger(b.scriptVersion) || !str(b.modelKey, 100) || typeof b.voices !== "object" || !speeds.every((x: string) => x === "normal" || x === "slow")) return json({ error: "invalid_job" }, 422);
      const { data, error } = await sb.from("edu_audio_jobs").insert({ book_id: b.bookId, track_id: b.trackId, script_version: b.scriptVersion, speeds, model_key: b.modelKey, voice_map: b.voices, budget_id: b.budgetId ?? null, estimate_eur: b.estimateEur ?? null, created_by: userId }).select("id").single();
      if (error) return error.code === "23505" ? json({ error: "duplicate_job", reason: "an open job already exists for this script version and model" }, 409) : json({ error: "save_failed", detail: error.message }, 400);
      return json({ jobId: data.id });
    }
    case "cancel_job": {
      const { data, error } = await sb.from("edu_audio_jobs").update({ status: "cancelled", finished_at: new Date().toISOString() }).eq("id", b.jobId).eq("status", "queued").select("id");
      return error ? json({ error: "save_failed" }, 400) : data?.length ? json({ ok: true }) : json({ error: "not_queued" }, 409);
    }
    case "run_next": {
      // Claims one queued job and runs it through generate(), which applies every paid-call gate. A blocked job
      // fails without spending; a timeout leaves the reservation 'uncertain' for reconciliation.
      await sb.rpc("edu_audio_jobs_mark_stale", { _minutes: 15 });
      const { data: claimed, error } = await sb.rpc("edu_audio_claim_job");
      if (error) return json({ error: "queue_unavailable" }, 503);
      const job = Array.isArray(claimed) ? claimed[0] : claimed;
      if (!job) return json({ idle: true });
      const { data: sc } = await sb.from("edu_audio_scripts").select("script").eq("book_id", job.book_id).eq("track_id", job.track_id).eq("version", job.script_version).maybeSingle();
      const { data: book } = await sb.from("edu_audio_books").select("language").eq("book_id", job.book_id).maybeSingle();
      const finish = (status: string, result: unknown, err: string | null) =>
        sb.from("edu_audio_jobs").update({ status, progress: status === "done" ? 100 : 0, result, error: err, finished_at: new Date().toISOString() }).eq("id", job.id);
      if (!sc || !book) { await finish("failed", null, "script or book missing"); return json({ jobId: job.id, status: "failed" }); }
      const res = await generate(sb, job.created_by, { bookId: job.book_id, trackId: job.track_id, script: sc.script, lang: book.language, voices: job.voice_map, modelKey: job.model_key, speeds: job.speeds, dryRun: false, budgetId: job.budget_id ?? undefined, scriptVersion: job.script_version });
      const out = await res.json().catch(() => ({}));
      const status = out.blockedBy ? "failed" : res.status === 200 ? "done" : out.error === "provider_timeout_billing_uncertain" ? "uncertain" : "failed";
      await finish(status, out, out.blockedBy ? `blocked: ${out.blockedBy}` : status === "done" ? null : String(out.error ?? res.status));
      return json({ jobId: job.id, status, result: out });
    }
    case "upload_human": {
      // A human recording of an existing script version, with its rights/consent record. Approval later still
      // needs independent verification, a pronunciation review and a second admin.
      if (!ID_RE.test(b.bookId ?? "") || !checkTrackId(b.trackId) || !["normal", "slow"].includes(b.speed) || !Number.isInteger(b.scriptVersion) || typeof b.audioBase64 !== "string") return json({ error: "invalid_upload" }, 422);
      const r = b.rights ?? {};
      if (!str(r.performer, 200) || !str(r.rightsHolder, 200) || !str(r.licence, 500) || !str(r.consentReference, 200)) return json({ error: "rights_required", reason: "performer, rights holder, licence and consent reference are required" }, 422);
      let audio: Uint8Array;
      try { audio = b64decode(b.audioBase64); } catch { return json({ error: "bad_audio_encoding" }, 400); }
      if (audio.length > MAX_UPLOAD_BYTES) return json({ error: "too_large" }, 413);
      const kind = sniff(audio);
      if (kind === "unknown") return json({ error: "audio_integrity", reason: "not MP3 or WAV" }, 422);
      try { validateAudio(audio, kind === "mp3" ? "audio/mpeg" : "audio/wav", kind); } catch (e) { if (e instanceof AudioIntegrityError) return json({ error: "audio_integrity", reason: e.message }, 422); throw e; }
      const { data: sc } = await sb.from("edu_audio_scripts").select("text_sha256").eq("book_id", b.bookId).eq("track_id", b.trackId).eq("version", b.scriptVersion).maybeSingle();
      if (!sc) return json({ error: "script_version_missing" }, 404);
      const { data: prev } = await sb.from("edu_audio_tracks").select("version").eq("book_id", b.bookId).eq("track_id", b.trackId).eq("speed", b.speed).order("version", { ascending: false }).limit(1).maybeSingle();
      const version = (prev?.version ?? 0) + 1;
      const audioSha256 = await sha256Hex(audio);
      const path = `${b.bookId}/${b.trackId}/${b.speed}-v${version}-human.${kind}`;
      const up = await sb.storage.from("edu-audio").upload(path, audio, { contentType: kind === "mp3" ? "audio/mpeg" : "audio/wav", upsert: false });
      if (up.error) return json({ error: "storage_failed" }, 502);
      const ins = await sb.from("edu_audio_tracks").insert({ book_id: b.bookId, track_id: b.trackId, speed: b.speed, version, text_sha256: sc.text_sha256, audio_sha256: audioSha256, state: "generated", storage_path: path, model_key: "human", disclosure: "Recorded by a human speaker", source: "human", script_version: b.scriptVersion, created_by: userId });
      if (ins.error) { await sb.storage.from("edu-audio").remove([path]); return json({ error: ins.error.code === "23505" ? "concurrent_upload_retry" : "save_failed" }, ins.error.code === "23505" ? 409 : 400); }
      const rr = await sb.from("edu_audio_recording_rights").insert({ book_id: b.bookId, track_id: b.trackId, speed: b.speed, version, performer: r.performer, rights_holder: r.rightsHolder, licence: r.licence, consent_reference: r.consentReference, territory: r.territory ?? "worldwide", expires_on: r.expiresOn ?? null, recorded_by: userId });
      if (rr.error) { await sb.from("edu_audio_tracks").delete().eq("storage_path", path).eq("state", "generated"); await sb.storage.from("edu-audio").remove([path]); return json({ error: "rights_failed", detail: rr.error.message }, 400); }
      return json({ version, audioSha256, path, state: "generated" });
    }
    case "submit_review": case "reject": case "adjudicate": case "pronunciation": case "approve": case "withdraw": {
      const caller = asCaller(auth);
      if (!caller) return json({ error: "config", reason: "SUPABASE_ANON_KEY missing: human decisions are never made with the service role" }, 500);
      const rpc: Record<string, [string, Record<string, unknown>]> = {
        submit_review: ["edu_audio_submit_for_review", { _book: b.bookId, _track: b.trackId, _speed: b.speed, _version: b.version }],
        reject: ["edu_audio_reject", { _book: b.bookId, _track: b.trackId, _speed: b.speed, _version: b.version, _reason: b.reason }],
        adjudicate: ["edu_audio_adjudicate", { _verification_id: b.verificationId, _index: b.index, _decision: b.decision, _note: b.note }],
        pronunciation: ["edu_audio_review_pronunciation", { _verification_id: b.verificationId, _verdict: b.verdict, _notes: b.notes ?? "" }],
        approve: ["edu_audio_approve", { _book: b.bookId, _track: b.trackId, _speed: b.speed, _version: b.version, _verification_id: b.verificationId }],
        withdraw: ["edu_audio_withdraw", { _book: b.bookId, _track: b.trackId, _speed: b.speed, _reason: b.reason }],
      };
      const [fn, args] = rpc[action];
      const { error } = await caller.rpc(fn, args);
      if (error) return json({ error: "refused", reason: String(error.message ?? "").replace(/^edu_audio: /, "") }, 409);
      if (action !== "withdraw") return json({ ok: true });
      // v0.9 (A3): a withdrawal also removes the public copy, so the old public URL stops working. The approved
      // original stays in the private bucket, and the publication record keeps path, checksum and reasons.
      const { data: gone } = await sb.from("edu_audio_publications").select("id, public_path").eq("book_id", b.bookId).eq("track_id", b.trackId).eq("speed", b.speed).not("withdrawn_at", "is", null).is("public_copy_removed_at", null);
      const failed: string[] = [];
      for (const g of gone ?? []) {
        const rm = await sb.storage.from("edu-audio-published").remove([g.public_path]);
        if (rm.error) { failed.push(g.public_path); continue; }
        await sb.from("edu_audio_publications").update({ public_copy_removed_at: new Date().toISOString() }).eq("id", g.id);
      }
      return failed.length
        ? json({ ok: true, withdrawn: true, publicCopyRemoved: false, retry: failed, warning: "withdrawn, but the public copy could not be removed; run withdraw cleanup again" }, 202)
        // v0.10: measured on staging (free plan): the Storage CDN keeps serving a deleted public object for about 60 s,
        // whatever Cache-Control the object carries (max-age=0 and no-cache included). The stable link stops at once,
        // because edu_audio_public_lookup returns nothing after withdrawal; only an already-known file address can
        // still be fetched from the CDN cache until it expires.
        : json({ ok: true, withdrawn: true, publicCopyRemoved: true, stableLinkActive: false, cachedFileMayRemainSeconds: 60,
            note: "Withdrawn. The stable link and QR code stop working now. A copy already cached by the CDN can still be fetched at its old file address for about a minute." });
    }
    case "publish": {
      // Copies the approved file to the public bucket after re-checking its checksum. Playback of a published track
      // never calls a speech provider, so it survives any provider shutdown.
      const { data: t } = await sb.from("edu_audio_tracks").select("*").eq("book_id", b.bookId).eq("track_id", b.trackId).eq("speed", b.speed).eq("version", b.version).maybeSingle();
      if (!t || t.state !== "approved") return json({ error: "not_approved" }, 409);
      const dl = await sb.storage.from("edu-audio").download(t.storage_path);
      if (dl.error || !dl.data) return json({ error: "storage_failed" }, 502);
      const bytes = new Uint8Array(await dl.data.arrayBuffer());
      if (await sha256Hex(bytes) !== t.audio_sha256) return json({ error: "checksum_mismatch", reason: "stored file differs from the approved audio" }, 409);
      const kind = sniff(bytes) === "wav" ? "wav" : "mp3";
      const path = publicPath(t.book_id, t.track_id, t.speed, t.version, kind);
      const up = await sb.storage.from("edu-audio-published").upload(path, bytes, { contentType: kind === "wav" ? "audio/wav" : "audio/mpeg", upsert: false, cacheControl: "60" }); // the CDN applies its own ~60 s minimum (measured v0.10); a lower value does not shorten withdrawal
      if (up.error && !/exists/i.test(String(up.error.message))) return json({ error: "storage_failed" }, 502);
      const ins = await sb.from("edu_audio_publications").insert({ book_id: t.book_id, track_id: t.track_id, speed: t.speed, version: t.version, public_path: path, audio_sha256: t.audio_sha256, published_by: userId });
      if (ins.error) {
        if (!up.error) await sb.storage.from("edu-audio-published").remove([path]);
        return json({ error: ins.error.code === "23505" ? "already_published" : "publish_refused", detail: ins.error.message }, 409);
      }
      const { data: m } = await sb.from("edu_audio_track_meta").select("stable_slug").eq("book_id", t.book_id).eq("track_id", t.track_id).maybeSingle();
      return json({ ok: true, path, stableSlug: m?.stable_slug ?? null });
    }
    case "signed_url": {
      // Short-lived playback of a private (unpublished) take for reviewers.
      if (typeof b.path !== "string" || !/^[A-Za-z0-9/_.-]+\.(mp3|wav)$/.test(b.path) || b.path.includes("..")) return json({ error: "invalid_path" }, 422);
      const { data, error } = await sb.storage.from("edu-audio").createSignedUrl(b.path, 300);
      return error ? json({ error: "storage_failed" }, 502) : json({ url: data.signedUrl, expiresIn: 300 });
    }
    default:
      return json({ error: "unknown_action" }, 400);
  }
}
