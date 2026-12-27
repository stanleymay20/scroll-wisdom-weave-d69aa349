/**
 * Educational audio core (pure TypeScript, no Deno or Node APIs except WebCrypto).
 *
 * Builds provider requests for language-learning audio: language-aware,
 * with pronunciation controls, a separately generated slow version,
 * multi-speaker dialogues, versioned track records with checksums, a human
 * review workflow, commercial-rights metadata, an AI-audio disclosure,
 * cost estimation with hard spending limits, and an export manifest for
 * printed textbooks.
 *
 * This module never calls a provider. The edge function `edu-audio` uses it
 * and refuses to call a provider unless every gate in `assertMayGenerate`
 * passes. Existing functions (text-to-speech, elevenlabs-tts, voice-tts) are
 * not changed.
 *
 * Provider facts used here were read on the providers' public documentation
 * on 26 December 2026 and must be re-checked before enabling paid calls:
 * - OpenAI speech: `speed` 0.25 to 4.0; `instructions` not with tts-1/tts-1-hd;
 *   the documentation reports tts-1, tts-1-hd and gpt-4o-mini-tts as deprecated,
 *   shutting down on 6 January 2027.
 * - ElevenLabs: `voice_settings.speed` 0.7 to 1.2; `language_code` is not
 *   supported for multilingual_v2 models; up to 3 pronunciation dictionary
 *   locators per request; text-to-dialogue takes up to 10 voices and works
 *   best at or below 2,000 characters per request.
 */

import { lifecycle, findModel } from "./speech/registry.ts";
// speech-lifecycle-guard: modelInfo() checks every MODELS key with lifecycle() from the single registry
import { assessEvidence, type VerificationEvidence } from "./speech/verify.ts";

export type Provider = "openai" | "elevenlabs";
export type Speed = "normal" | "slow";

export interface Segment {
  speaker: string; // cast name, e.g. "Laura"
  text: string;
  lang: string; // BCP-47, e.g. "de-DE"
}

export interface VoiceMap {
  [speaker: string]: { provider: Provider; voiceId: string };
}

export interface PronunciationRule {
  grapheme: string; // the word as written
  alias?: string; // spelling substitution (works with all models)
  ipa?: string; // phoneme (only models that support phoneme tags)
}

export interface ModelInfo {
  provider: Provider;
  model: string;
  supportsLanguageCode: boolean;
  supportsPhonemes: boolean;
  speedRange: [number, number] | null; // null: no speed parameter
  // v0.7: no lifecycle data here; shutdown dates come only from speech/models.json via the registry
  maxChars: number;
}

/** Known models. Facts as documented on 26 Dec 2026; re-check before use. */
export const MODELS: Record<string, ModelInfo> = {
  "openai:tts-1": { provider: "openai", model: "tts-1", supportsLanguageCode: false, supportsPhonemes: false, speedRange: [0.25, 4.0], maxChars: 4096 },
  "openai:gpt-4o-mini-tts": { provider: "openai", model: "gpt-4o-mini-tts", supportsLanguageCode: false, supportsPhonemes: false, speedRange: null, maxChars: 4096 },
  "openai:gpt-realtime-2.1-mini": { provider: "openai", model: "gpt-realtime-2.1-mini", supportsLanguageCode: false, supportsPhonemes: false, speedRange: null, maxChars: 4096 },
  "elevenlabs:eleven_multilingual_v2": { provider: "elevenlabs", model: "eleven_multilingual_v2", supportsLanguageCode: false, supportsPhonemes: false, speedRange: [0.7, 1.2], maxChars: 2000 },
  "elevenlabs:eleven_turbo_v2_5": { provider: "elevenlabs", model: "eleven_turbo_v2_5", supportsLanguageCode: true, supportsPhonemes: false, speedRange: [0.7, 1.2], maxChars: 2000 },
  "elevenlabs:eleven_v3": { provider: "elevenlabs", model: "eleven_v3", supportsLanguageCode: true, supportsPhonemes: true, speedRange: [0.7, 1.2], maxChars: 2000 },
};

export const SLOW_TARGET = 0.8; // requested slow speed, clamped into the model's range

export class GateError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export function modelInfo(key: string, today: string): ModelInfo {
  const m = MODELS[key];
  if (!m) throw new GateError("unknown_model", `Unknown model ${key}`);
  const lc = lifecycle(key, today); // single registry (A1.13)
  if (lc.state === "blocked") throw new GateError("model_sunset", `${key} is past its documented shutdown date ${lc.entry?.shutdown}`);
  if (lc.state === "unknown") throw new GateError("unknown_model", `${key} is not in the speech model registry`);
  return m;
}

/** Apply pronunciation rules as text substitution (aliases), or mark phonemes when supported. */
export function applyPronunciation(text: string, rules: PronunciationRule[], m: ModelInfo): string {
  let out = text;
  for (const r of rules) {
    const re = new RegExp(`(?<![\\p{L}])${escapeRe(r.grapheme)}(?![\\p{L}])`, "gu");
    if (r.ipa && m.supportsPhonemes) out = out.replace(re, `<phoneme alphabet="ipa" ph="${r.ipa}">${r.grapheme}</phoneme>`);
    else if (r.alias) out = out.replace(re, r.alias);
  }
  return out;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function speedFor(speed: Speed, m: ModelInfo): number | null {
  if (speed === "normal") return m.speedRange ? 1.0 : null;
  if (!m.speedRange) return null; // slow speech must then come from instructions or a different model
  return Math.min(Math.max(SLOW_TARGET, m.speedRange[0]), m.speedRange[1]);
}

export interface ProviderRequest {
  provider: Provider;
  endpoint: string; // path only; the base URL and key are added by the caller
  body: Record<string, unknown>;
  chars: number;
}

/** Build one request per segment (or one dialogue request for ElevenLabs v3). No network. */
export function buildRequests(
  segments: Segment[],
  voices: VoiceMap,
  modelKey: string,
  speed: Speed,
  rules: PronunciationRule[],
  today: string,
): ProviderRequest[] {
  const m = modelInfo(modelKey, today);
  if (findModel(modelKey)?.api === "realtime") throw new GateError("use_realtime", "Realtime models are not called through /v1/audio/speech; use speech/realtime.ts and verify the transcript");
  if (!segments.length) throw new GateError("empty", "No segments");
  const sp = speedFor(speed, m);
  if (speed === "slow" && sp === null && m.provider === "openai" && m.model === "gpt-4o-mini-tts") {
    // documented: speed not supported; use instructions instead
  } else if (speed === "slow" && sp === null) {
    throw new GateError("no_slow", `${modelKey} cannot generate slow speech`);
  }
  const langs = new Set(segments.map((s) => s.lang.split("-")[0]));
  for (const s of segments) {
    if (!voices[s.speaker]) throw new GateError("no_voice", `No voice for speaker ${s.speaker}`);
    if (voices[s.speaker].provider !== m.provider) throw new GateError("voice_provider", `Voice for ${s.speaker} is not a ${m.provider} voice`);
  }
  const reqs: ProviderRequest[] = [];
  if (m.provider === "elevenlabs" && m.model === "eleven_v3" && new Set(segments.map((s) => s.speaker)).size > 1) {
    if (new Set(segments.map((s) => s.speaker)).size > 10) throw new GateError("too_many_voices", "More than 10 voices in one dialogue");
    const inputs = segments.map((s) => ({ text: applyPronunciation(s.text, rules, m), voice_id: voices[s.speaker].voiceId }));
    const chars = inputs.reduce((n, i) => n + i.text.length, 0);
    if (chars > m.maxChars) throw new GateError("too_long", `Dialogue has ${chars} characters; split it (limit ${m.maxChars})`);
    const body: Record<string, unknown> = { inputs, model_id: m.model };
    if (langs.size === 1 && m.supportsLanguageCode) body.language_code = [...langs][0];
    if (sp !== null) body.settings = { speed: sp };
    reqs.push({ provider: "elevenlabs", endpoint: "/v1/text-to-dialogue", body, chars });
    return reqs;
  }
  for (const s of segments) {
    const text = applyPronunciation(s.text, rules, m);
    if (text.length > m.maxChars) throw new GateError("too_long", `Segment has ${text.length} characters (limit ${m.maxChars})`);
    const lang = s.lang.split("-")[0];
    if (m.provider === "openai") {
      const body: Record<string, unknown> = { model: m.model, voice: voices[s.speaker].voiceId, input: text, response_format: "mp3" };
      if (sp !== null) body.speed = sp;
      if (m.model !== "tts-1" && m.model !== "tts-1-hd") {
        body.instructions = `Speak ${lang === "de" ? "standard German" : lang} clearly for language learners${speed === "slow" ? ", slowly, with short pauses between phrases" : ""}.`;
      }
      reqs.push({ provider: "openai", endpoint: "/v1/audio/speech", body, chars: text.length });
    } else {
      const body: Record<string, unknown> = { text, model_id: m.model };
      if (m.supportsLanguageCode) body.language_code = lang;
      if (sp !== null) body.voice_settings = { speed: sp };
      reqs.push({ provider: "elevenlabs", endpoint: `/v1/text-to-speech/${voices[s.speaker].voiceId}`, body, chars: text.length });
    }
  }
  return reqs;
}


// ---------- v0.6: request validation and idempotency ----------

export function validateRequest(p: { bookId?: unknown; trackId?: unknown; script?: unknown; lang?: unknown; voices?: unknown; modelKey?: unknown }): void {
  if (typeof p.bookId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(p.bookId)) throw new GateError("bad_id", "Invalid book id");
  if (typeof p.trackId !== "string" || !/^C?\d+\.\d\d[a-z]?$/.test(p.trackId)) throw new GateError("bad_id", "Invalid track id");
  if (typeof p.script !== "string" || !p.script.trim() || p.script.length > 20000) throw new GateError("bad_script", "Script missing or longer than 20,000 characters");
  if (typeof p.lang !== "string" || !/^[a-z]{2}(-[A-Z]{2})?$/.test(p.lang)) throw new GateError("bad_lang", "Invalid language tag");
  if (typeof p.modelKey !== "string" || !MODELS[p.modelKey]) throw new GateError("unknown_model", "Unknown model");
  if (!p.voices || typeof p.voices !== "object") throw new GateError("no_voice", "No voices");
  for (const v of Object.values(p.voices as Record<string, { voiceId?: unknown }>)) {
    if (typeof v?.voiceId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v.voiceId)) throw new GateError("bad_voice", "Invalid voice id");
  }
}

/** One key per (book, track, speed, script, model, voices): a retry can never be billed twice. */
export async function idempotencyKey(p: { bookId: string; trackId: string; speed: Speed; textSha256: string; modelKey: string; voices: VoiceMap }): Promise<string> {
  const voices = Object.keys(p.voices).sort().map((k) => `${k}=${p.voices[k].provider}:${p.voices[k].voiceId}`).join(",");
  return sha256Hex([p.bookId, p.trackId, p.speed, p.textSha256, p.modelKey, voices].join("|"));
}

// ---------- cost estimation and hard limits ----------

/** Rates are set by the operator from the provider's current price list. Unknown rate = refuse. */
export interface RateCard {
  [modelKey: string]: { eurPerMillionChars: number; source: string; checkedOn: string } | undefined;
}

export function estimateCost(reqs: ProviderRequest[], modelKey: string, rates: RateCard): number {
  const r = rates[modelKey];
  if (!r || !(r.eurPerMillionChars > 0)) throw new GateError("rate_unknown", `No verified rate for ${modelKey}; refusing to estimate`);
  const chars = reqs.reduce((n, q) => n + q.chars, 0);
  return Math.round(((chars * r.eurPerMillionChars) / 1e6) * 10000) / 10000;
}

export interface Budget {
  approvedBy: string | null; // a named person, recorded in the ledger
  limitEur: number; // hard limit for this approval
  spentEur: number; // already spent under this approval (from the ledger)
}

export interface GenerationGates {
  paidCallsEnabled: boolean; // environment flag, default false
  dryRun: boolean;
  budget: Budget;
  estimateEur: number;
  rights: RightsMetadata;
}

/** Throws unless every gate passes. Missing or ambiguous data fails closed. */
export function assertMayGenerate(g: GenerationGates): void {
  if (g.dryRun) throw new GateError("dry_run", "Dry run: no provider call");
  if (!g.paidCallsEnabled) throw new GateError("paid_disabled", "Paid provider calls are disabled (EDU_AUDIO_PAID_CALLS is not 'enabled')");
  if (!g.budget.approvedBy || !g.budget.approvedBy.trim()) throw new GateError("no_approval", "No named approver for spending");
  if (!(g.budget.limitEur > 0)) throw new GateError("no_budget", "No spending limit set");
  if (!(g.estimateEur >= 0) || !Number.isFinite(g.estimateEur)) throw new GateError("bad_estimate", "Cost estimate missing");
  if (g.budget.spentEur + g.estimateEur > g.budget.limitEur) {
    throw new GateError("over_budget", `Estimate ${g.estimateEur} € + spent ${g.budget.spentEur} € exceeds limit ${g.budget.limitEur} €`);
  }
  assertRights(g.rights);
}

// ---------- rights, disclosure ----------

export interface RightsMetadata {
  provider: Provider;
  plan: string | null; // the account plan the audio is generated under
  commercialUseConfirmed: boolean; // set only after a person checked the provider terms for that plan
  termsUrl: string | null;
  termsCheckedOn: string | null; // ISO date
  checkedBy: string | null;
}

export function assertRights(r: RightsMetadata): void {
  if (!r.plan) throw new GateError("rights_plan", "Account plan unknown");
  if (!r.commercialUseConfirmed) throw new GateError("rights_unconfirmed", "Commercial use not confirmed by a person");
  if (!r.termsUrl || !r.termsCheckedOn || !r.checkedBy) throw new GateError("rights_incomplete", "Terms URL, check date or checker missing");
}

export function disclosure(provider: Provider, voiceName: string, locale = "en"): string {
  const p = provider === "openai" ? "OpenAI" : "ElevenLabs";
  return locale === "de"
    ? `KI-generierte Stimme (${p}, Stimme „${voiceName}“). Keine menschliche Sprecherin, kein menschlicher Sprecher.`
    : `AI-generated voice (${p}, voice "${voiceName}"). This is not a human speaker.`;
}

// ---------- versioned tracks, checksums, review ----------

export type ReviewState = "draft" | "generated" | "in_review" | "approved" | "rejected" | "retired";

const TRANSITIONS: Record<ReviewState, ReviewState[]> = {
  draft: ["generated"],
  generated: ["in_review", "retired"],
  in_review: ["approved", "rejected"],
  rejected: ["generated", "retired"],
  approved: ["retired"],
  retired: [],
};

export interface TrackVersion {
  bookId: string; // e.g. "cgm-a1"
  trackId: string; // printed id, e.g. "13.01"
  speed: Speed;
  version: number;
  textSha256: string; // checksum of the source script
  audioSha256: string | null; // checksum of the stored audio file
  state: ReviewState;
  reviewer: string | null;
  reviewedAt: string | null;
  note: string | null;
}

/**
 * v0.7 (A1.5): approval takes checksum-bound verification EVIDENCE and the approved script, not a boolean.
 * The same rule is enforced again by the database (edu_audio_approve + trigger); this check fails early.
 */
export function transition(v: TrackVersion, to: ReviewState, who: string | null, at: string, note: string | null = null, approval?: { evidence: VerificationEvidence; script: string }): TrackVersion {
  if (!TRANSITIONS[v.state].includes(to)) throw new GateError("bad_transition", `${v.state} → ${to} not allowed`);
  if ((to === "approved" || to === "rejected") && !who) throw new GateError("no_reviewer", "A named reviewer is required");
  if (to === "approved" && !v.audioSha256) throw new GateError("no_audio", "Cannot approve a version without stored audio");
  if (to === "approved") {
    if (!approval?.evidence || typeof approval.script !== "string") throw new GateError("not_verified", "Approval needs verification evidence bound to the script and audio checksums");
    const a = assessEvidence(approval.evidence, v, approval.script, who!);
    if (a.ok === false) throw new GateError("not_verified", `Evidence does not allow approval: ${(a as { reasons: string[] }).reasons.join(", ")}`);
  }
  if (to === "rejected" && !note) throw new GateError("no_reason", "A rejection needs a reason");
  return { ...v, state: to, reviewer: who ?? v.reviewer, reviewedAt: to === "approved" || to === "rejected" ? at : v.reviewedAt, note: note ?? v.note };
}

/** A new script text means a new version; the old version keeps its record. */
export function nextVersion(prev: TrackVersion | null, base: Omit<TrackVersion, "version" | "state" | "reviewer" | "reviewedAt" | "note" | "audioSha256">): TrackVersion {
  if (prev && prev.textSha256 === base.textSha256 && prev.state !== "rejected") return prev;
  return { ...base, version: prev ? prev.version + 1 : 1, audioSha256: null, state: "draft", reviewer: null, reviewedAt: null, note: null };
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data.normalize("NFC")) : data;
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function storagePath(v: TrackVersion): string {
  if (!/^[A-Za-z0-9-]+$/.test(v.bookId) || !/^C?\d+\.\d\d[a-z]?$/.test(v.trackId)) throw new GateError("bad_id", "Invalid book or track id");
  return `edu-audio/${v.bookId}/${v.trackId}/v${v.version}/${v.trackId}_${v.speed}.mp3`;
}

// ---------- export for printed books ----------

export interface ManifestEntry {
  trackId: string;
  speed: Speed;
  version: number;
  file: string;
  audioSha256: string;
  disclosure: string;
}

/** Only approved versions are exported; anything else fails closed. */
export function exportManifest(bookId: string, versions: TrackVersion[], disclosures: Record<string, string>): { bookId: string; tracks: ManifestEntry[] } {
  const latest = new Map<string, TrackVersion>();
  for (const v of versions) {
    if (v.bookId !== bookId) continue;
    const k = `${v.trackId}|${v.speed}`;
    if (!latest.has(k) || latest.get(k)!.version < v.version) latest.set(k, v);
  }
  const tracks: ManifestEntry[] = [];
  const missing: string[] = [];
  for (const [k, v] of [...latest].sort(([a], [b]) => a.localeCompare(b))) {
    if (v.state !== "approved" || !v.audioSha256) {
      missing.push(k);
      continue;
    }
    tracks.push({ trackId: v.trackId, speed: v.speed, version: v.version, file: storagePath(v), audioSha256: v.audioSha256, disclosure: disclosures[k] ?? "" });
  }
  if (missing.length) throw new GateError("not_approved", `Latest version not approved: ${missing.join(", ")}`);
  if (tracks.some((t) => !t.disclosure)) throw new GateError("no_disclosure", "Every exported track needs an AI disclosure");
  return { bookId, tracks };
}

// ---------- script parsing (dialogue markup used by the textbook) ----------

/** Parse "| **Name:** text" dialogue lines into segments. Other lines become a narrator segment. */
export function parseDialogue(md: string, lang: string, narrator = "Narrator"): Segment[] {
  const out: Segment[] = [];
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith(":::")) continue;
    const m = line.match(/^\|\s*\*\*([^*:]+):\*\*\s*(.+)$/);
    if (m) out.push({ speaker: m[1].trim(), text: m[2].trim(), lang });
    else out.push({ speaker: narrator, text: line.replace(/[*_]/g, ""), lang });
  }
  return out;
}
