/**
 * edu-audio: educational audio for textbooks (e.g. Complete German Mastery).
 *
 * Default is a DRY RUN: it parses the script, builds the provider requests for
 * the normal and the separately generated slow version, estimates the cost and
 * returns them. It makes no provider call.
 *
 * A paid call happens only if ALL of these hold (fail closed otherwise):
 *   - the caller is an admin (has_role 'admin');
 *   - EDU_AUDIO_PAID_CALLS === "enabled" in the function's environment;
 *   - the request has dryRun: false;
 *   - an approved budget row exists (edu_audio_budgets) with a named approver,
 *     and estimate + already spent stays within its hard limit;
 *   - a rights record for the provider plan confirms commercial use;
 *   - a verified rate exists for the model (edu_audio_rates).
 * Provider keys come only from the function environment, never from the request.
 * Existing functions (text-to-speech, elevenlabs-tts, voice-tts) are unchanged.
 */
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import {
  assertMayGenerate, buildRequests, disclosure, estimateCost, GateError, idempotencyKey, nextVersion, parseDialogue, validateRequest,
  type PronunciationRule, type RateCard, type RightsMetadata, sha256Hex, type Speed, storagePath, type VoiceMap,
} from "../_shared/edu-audio.ts";
import { validateAudio, concatMp3, AudioIntegrityError } from "../_shared/speech/audio.ts";
import { discrepanciesFor, evidenceSha256 } from "../_shared/speech/verify.ts";
import { studioAction } from "./studio.ts";

const PROVIDER_TIMEOUT_MS = 60000; // A1.4: a call that exceeds this is treated as "billing uncertain"

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

/** A partial multi-request take may already have cost money: treat any provider error after the first success as billed. */
const parts_billed = (e: unknown) => /partial_billed/.test(String((e as Error)?.message ?? ""));

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return json({ error: "config" }, 500);
  const sb = createClient(url, key, { auth: { persistSession: false } });
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return json({ error: "auth_required" }, 401);
  const { data: u } = await sb.auth.getUser(auth.slice(7));
  if (!u?.user) return json({ error: "auth_required" }, 401);
  const { data: isAdmin } = await sb.rpc("has_role", { _user_id: u.user.id, _role: "admin" });
  // v0.10: the human decisions are also open to holders of a scoped Studio grant (publisher, audio producer,
  // linguistic or audio reviewer, publication approver). They run as the caller, and the database functions check
  // the grant for that book (edu_audio_can). Everything else (generation, uploads, imports, publishing, verification
  // records) stays platform-admin only, so an external reviewer never needs the platform admin role.
  const HUMAN = new Set(["submit_review", "reject", "adjudicate", "pronunciation", "approve", "withdraw"]);
  const peek = new URL(req.url).searchParams.get("action");
  let early: string | null = peek;
  if (!early) { try { early = (await req.clone().json())?.action ?? null; } catch { early = null; } }
  if (!isAdmin && !(early && HUMAN.has(early))) return json({ error: "forbidden" }, 403);

  // v0.7: record independent verification evidence for a stored version (A1.5/A1.7). The discrepancies are computed
  // here from the approved script, never taken from the request; the script must match the stored checksum.
  // v0.8: the action may be named in the query (?action=...) or in the JSON body ({ action: ... }).
  // deno-lint-ignore no-explicit-any
  let body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (!body || typeof body !== "object") return json({ error: "bad_json" }, 400);
  const action = new URL(req.url).searchParams.get("action") ?? (typeof body.action === "string" ? body.action : null);
  if (action === "record_verification") {
    const v: { bookId: string; trackId: string; speed: "normal" | "slow"; version: number; script: string; providerTranscript: string | null; asrTranscript: string; asrModel: string } = body;
    const { data: tr } = await sb.from("edu_audio_tracks").select("*").eq("book_id", v.bookId).eq("track_id", v.trackId).eq("speed", v.speed).eq("version", v.version).maybeSingle();
    if (!tr || !tr.audio_sha256) return json({ error: "version_missing" }, 404);
    if (await sha256Hex(v.script) !== tr.text_sha256) return json({ error: "script_checksum_mismatch" }, 409);
    if (typeof v.asrTranscript !== "string" || !v.asrTranscript.trim() || typeof v.asrModel !== "string" || !v.asrModel.trim()) return json({ error: "asr_missing" }, 422);
    const discrepancies = discrepanciesFor(v.script, v.providerTranscript ?? null, v.asrTranscript);
    const evidence = { bookId: v.bookId, trackId: v.trackId, speed: v.speed, version: v.version, textSha256: tr.text_sha256, audioSha256: tr.audio_sha256, providerTranscript: v.providerTranscript ?? null, asrTranscript: v.asrTranscript, asrModel: v.asrModel, discrepancies, adjudications: [], pronunciation: null };
    const { data: row, error } = await sb.from("edu_audio_verifications").insert({ book_id: v.bookId, track_id: v.trackId, speed: v.speed, version: v.version, text_sha256: tr.text_sha256, audio_sha256: tr.audio_sha256, provider_transcript: v.providerTranscript ?? null, asr_transcript: v.asrTranscript, asr_model: v.asrModel, discrepancies, evidence_sha256: await evidenceSha256(evidence), created_by: u.user.id }).select("id").single();
    if (error) return json({ error: "record_failed" }, 500);
    return json({ verificationId: row.id, discrepancies, next: discrepancies.length ? "adjudicate every discrepancy (edu_audio_adjudicate), then pronunciation review, then edu_audio_approve by a second admin" : "pronunciation review, then edu_audio_approve by a second admin" });
  }

  // v0.8 Audio Production Studio actions (admin only; see studio.ts)
  if (action && action !== "generate") return await studioAction(action, body, sb, u.user.id, auth, generate);
  return await generate(sb, u.user.id, body as GenerationRequest);
});

export type GenerationRequest = {
  bookId: string; trackId: string; script: string; lang: string; voices: VoiceMap; modelKey: string;
  pronunciation?: PronunciationRule[]; speeds?: Speed[]; dryRun?: boolean; budgetId?: string; voiceName?: string; scriptVersion?: number;
};

/** The generation path (dry run by default). Used by a direct admin request and by the Studio queue runner. */
// deno-lint-ignore no-explicit-any
async function generate(sb: any, userId: string, p: GenerationRequest): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const today = new Date().toISOString().slice(0, 10);
  const speeds: Speed[] = p.speeds?.length ? p.speeds : ["normal", "slow"];
  try {
    validateRequest(p); // A6: validate before any lookup or provider call
    const segments = parseDialogue(p.script, p.lang);
    const textSha256 = await sha256Hex(p.script);
    const { data: rateRows } = await sb.from("edu_audio_rates").select("model_key, eur_per_million_chars, source, checked_on");
    const rates: RateCard = Object.fromEntries((rateRows ?? []).map((r: { model_key: string; eur_per_million_chars: number | string; source: string; checked_on: string }) => [r.model_key, { eurPerMillionChars: Number(r.eur_per_million_chars), source: r.source, checkedOn: r.checked_on }]));
    const plan = speeds.map((speed) => {
      const reqs = buildRequests(segments, p.voices, p.modelKey, speed, p.pronunciation ?? [], today);
      let estimateEur: number | null = null, estimateError: string | null = null;
      try { estimateEur = estimateCost(reqs, p.modelKey, rates); } catch (e) { estimateError = (e as Error).message; }
      return { speed, reqs, estimateEur, estimateError };
    });
    const dryRun = p.dryRun !== false;
    const totalEstimate = plan.every((x) => x.estimateEur !== null) ? plan.reduce((n, x) => n + (x.estimateEur ?? 0), 0) : NaN;
    const provider = p.voices[segments[0].speaker]?.provider;
    const { data: rightsRow } = await sb.from("edu_audio_rights").select("*").eq("provider", provider).eq("active", true).maybeSingle();
    const rights: RightsMetadata = {
      provider, plan: rightsRow?.plan ?? null, commercialUseConfirmed: !!rightsRow?.commercial_use_confirmed,
      termsUrl: rightsRow?.terms_url ?? null, termsCheckedOn: rightsRow?.terms_checked_on ?? null, checkedBy: rightsRow?.checked_by ?? null,
    };
    const { data: budget } = p.budgetId ? await sb.from("edu_audio_budgets").select("*").eq("id", p.budgetId).maybeSingle() : { data: null };
    try {
      assertMayGenerate({
        paidCallsEnabled: Deno.env.get("EDU_AUDIO_PAID_CALLS") === "enabled", dryRun,
        budget: { approvedBy: budget?.approved_by ?? null, limitEur: Number(budget?.limit_eur ?? 0), spentEur: Number(budget?.spent_eur ?? 0) },
        estimateEur: totalEstimate, rights,
      });
    } catch (e) {
      if (e instanceof GateError) return json({ dryRun: true, blockedBy: e.code, reason: e.message, textSha256, plan: plan.map(({ speed, reqs, estimateEur, estimateError }) => ({ speed, requests: reqs, estimateEur, estimateError })) });
      throw e;
    }
    // ---- paid path (reached only after every gate) ----
    // v0.6: per speed, reserve -> call provider -> upload -> record -> commit; any failure releases the
    // reservation and removes an orphaned upload. A repeated request with the same idempotency key
    // returns the stored result and is never billed twice.
    const results = [];
    for (const x of plan) {
      const key = await idempotencyKey({ bookId: p.bookId, trackId: p.trackId, speed: x.speed, textSha256, modelKey: p.modelKey, voices: p.voices });
      const { data: resv, error: resvErr } = await sb.rpc("edu_audio_reserve", { _budget_id: p.budgetId, _key: key, _amount_eur: x.estimateEur });
      if (resvErr) return json({ error: "budget", reason: resvErr.message }, 409);
      const rv = Array.isArray(resv) ? resv[0] : resv;
      if (rv?.replay) { results.push({ speed: x.speed, replay: true, status: rv.status, path: rv.result_path }); continue; }
      let uploaded: string | null = null;
      let sentAny = false; // once a request was sent, the provider may bill even if we never see a response
      let billed = false;
      try {
        const parts: Uint8Array[] = [];
        for (const r of x.reqs) {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), PROVIDER_TIMEOUT_MS);
          let res: Response;
          try {
            sentAny = true;
            res = r.provider === "openai"
              ? await fetch("https://api.openai.com" + r.endpoint, { method: "POST", signal: ctl.signal, headers: { Authorization: `Bearer ${Deno.env.get("OPENAI_API_KEY")}`, "Content-Type": "application/json" }, body: JSON.stringify(r.body) })
              : await fetch("https://api.elevenlabs.io" + r.endpoint, { method: "POST", signal: ctl.signal, headers: { "xi-api-key": Deno.env.get("ELEVENLABS_API_KEY") ?? "", "Content-Type": "application/json", Accept: "audio/mpeg" }, body: JSON.stringify(r.body) });
          } finally { clearTimeout(timer); }
          if (!res.ok) throw new Error(`provider ${r.provider} ${res.status}${parts.length ? " partial_billed" : ""}`);
          const body = new Uint8Array(await res.arrayBuffer());
          validateAudio(body, res.headers.get("content-type"), "mp3"); // A1.18: real MP3, declared as MP3, not truncated
          parts.push(body);
        }
        billed = parts.length === x.reqs.length;
        const audio = concatMp3(parts); // strips repeated ID3 headers between segments
        const { data: prev } = await sb.from("edu_audio_tracks").select("*").eq("book_id", p.bookId).eq("track_id", p.trackId).eq("speed", x.speed).order("version", { ascending: false }).limit(1).maybeSingle();
        const v = nextVersion(prev ? { bookId: prev.book_id, trackId: prev.track_id, speed: prev.speed, version: prev.version, textSha256: prev.text_sha256, audioSha256: prev.audio_sha256, state: prev.state, reviewer: prev.reviewer, reviewedAt: prev.reviewed_at, note: prev.note } : null, { bookId: p.bookId, trackId: p.trackId, speed: x.speed, textSha256 });
        const version = prev && v === prev ? prev.version + 1 : v.version;
        const audioSha256 = await sha256Hex(audio);
        const path = storagePath({ ...v, version });
        const up = await sb.storage.from("edu-audio").upload(path, audio, { contentType: "audio/mpeg", upsert: false });
        if (up.error) throw up.error;
        uploaded = path;
        const ins = await sb.from("edu_audio_tracks").insert({ book_id: v.bookId, track_id: v.trackId, speed: v.speed, version, text_sha256: v.textSha256, audio_sha256: audioSha256, state: "generated", storage_path: path, model_key: p.modelKey, disclosure: disclosure(provider, p.voiceName ?? "unknown"), rights_id: rightsRow.id, created_by: userId, script_version: p.scriptVersion ?? null });
        if (ins.error) throw ins.error;
        const cm = await sb.rpc("edu_audio_commit", { _reservation_id: rv.reservation_id, _result_path: path, _note: `${p.bookId} ${p.trackId} ${x.speed} v${version}` });
        if (cm.error) throw cm.error; // the track row exists; a retry with the same key replays instead of paying twice
        results.push({ speed: x.speed, version, path, audioSha256, state: "generated", commit: cm.data });
      } catch (err) {
        if (uploaded) await sb.storage.from("edu-audio").remove([uploaded]); // rollback orphan file
        if (uploaded) await sb.from("edu_audio_tracks").delete().eq("storage_path", uploaded).eq("state", "generated");
        const aborted = (err as Error)?.name === "AbortError";
        const integrity = err instanceof AudioIntegrityError;
        if (billed || parts_billed(err) || integrity) {
          // the provider delivered (and billed) at least one body: record the spend
          await sb.rpc("edu_audio_commit", { _reservation_id: rv.reservation_id, _result_path: null, _note: `${p.bookId} ${p.trackId} ${x.speed}: billed, but ${integrity ? "audio failed integrity" : "storage or record failed"}` });
        } else if (aborted || (sentAny && /fetch|network|connection/i.test(String((err as Error)?.message)))) {
          // A1.9: we cannot know whether the provider billed: hold the money and flag for reconciliation
          await sb.rpc("edu_audio_mark_uncertain", { _reservation_id: rv.reservation_id, _note: `${p.bookId} ${p.trackId} ${x.speed}: ${aborted ? "timeout" : "network"} after request was sent` });
        } else await sb.rpc("edu_audio_release", { _reservation_id: rv.reservation_id });
        console.error("[edu-audio] generation failed and was rolled back", (err as Error)?.name, (err as Error)?.message);
        return json({ error: aborted ? "provider_timeout_billing_uncertain" : integrity ? "audio_integrity" : "provider_or_storage_failed", completed: results }, 502);
      }
    }
    return json({ dryRun: false, results });
  } catch (e) {
    if (e instanceof GateError) return json({ error: e.code, reason: e.message }, 422);
    console.error("[edu-audio]", e);
    return json({ error: "internal" }, 500);
  }
}
