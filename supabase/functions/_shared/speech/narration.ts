/**
 * General narration through the provider-independent router — v0.7.
 * Order (POLICY.narration): ElevenLabs -> OpenAI Realtime -> legacy OpenAI speech (until its shutdown) -> device voice.
 * A provider is tried only if: its key is configured, its operator flag is on, its model is usable today (registry),
 * and (for ElevenLabs and Realtime) the database spending limit accepts a reservation (A1.12; fail closed when no
 * spend controller is given). Every provider body is checked for type and integrity (A1.18). Every network step has
 * a timeout (A1.4). A Realtime response that was created but rejected is settled as "uncertain" (may be billed).
 */
import { planSpeech, isTransient } from "./router.ts";
import { usable } from "./registry.ts";
import { runRealtime, pcm16ToWav, type SocketLike } from "./realtime.ts";
import { validateAudio, AudioIntegrityError } from "./audio.ts";
import { estimateUnits, type Reservation, type SpendRequest } from "./spend.ts";

export const REALTIME_VOICE: Record<string, string> = { alloy: "alloy", echo: "echo", shimmer: "shimmer", nova: "coral", onyx: "ash", fable: "sage" };

export interface NarrationEnv {
  OPENAI_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_NARRATION_VOICE?: string;
  SPEECH_ENABLE_ELEVENLABS?: string; // "enabled"
  SPEECH_ENABLE_REALTIME?: string; // "enabled"
  SPEECH_ENABLE_LEGACY_OPENAI?: string; // "disabled" switches the legacy path off before its shutdown
  SPEECH_SPEND_ENFORCE_LEGACY?: string; // "enabled": legacy calls also need a provider spend reservation
}

export interface SpendController {
  reserve(r: SpendRequest): Promise<Reservation>;
  settle(id: string, outcome: "consumed" | "not_consumed" | "uncertain"): Promise<void>;
}

export type NarrationResult =
  | { ok: true; audio: Uint8Array; contentType: string; provider: string; model: string; transcript: string | null; warnings: string[] }
  | { ok: false; fallback: "browser"; reason: string; warnings: string[] };

export interface NarrationDeps {
  fetch: typeof fetch;
  /** Mints a client secret and returns a socket factory (see realtime.ts). Absent = Realtime not wired. */
  connectRealtime?: (voice: string) => Promise<() => SocketLike>;
  spend?: SpendController;
  timeoutMs?: number;
  requestKey?: string; // idempotency base for spend reservations (e.g. request id)
}

async function timedFetch(f: typeof fetch, url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await f(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(t); }
}

export async function synthesizeNarration(args: { text: string; voice: string; today: string }, env: NarrationEnv, deps: NarrationDeps): Promise<NarrationResult> {
  const on = (v?: string) => v === "enabled";
  const ms = deps.timeoutMs ?? 30000;
  const plan = planSpeech("narration", [
    { model: "elevenlabs:eleven_multilingual_v2", enabled: !!env.ELEVENLABS_API_KEY && !!env.ELEVENLABS_NARRATION_VOICE && on(env.SPEECH_ENABLE_ELEVENLABS) },
    { model: "openai:gpt-realtime-2.1-mini", enabled: !!env.OPENAI_API_KEY && on(env.SPEECH_ENABLE_REALTIME) && !!deps.connectRealtime },
    { model: "openai:tts-1", enabled: !!env.OPENAI_API_KEY && env.SPEECH_ENABLE_LEGACY_OPENAI !== "disabled" },
  ], args.today);
  if (plan.kind !== "generate") return { ok: false, fallback: "browser", reason: plan.kind === "degrade" ? plan.reason : "not_generated", warnings: plan.kind === "degrade" ? plan.warnings : [] };
  const warnings = [...plan.warnings];
  const key = deps.requestKey ?? crypto.randomUUID();
  for (const m of plan.attempts) {
    const [provider, model] = m.split(":") as ["openai" | "elevenlabs", string];
    const needsSpend = m !== "openai:tts-1" || on(env.SPEECH_SPEND_ENFORCE_LEGACY);
    let reservation: string | null = null;
    if (needsSpend) {
      if (!deps.spend) { warnings.push(`${m} skipped: no spending control`); continue; }
      const u = estimateUnits(provider, model, args.text);
      const r = await deps.spend.reserve({ provider, model, unit: u.unit, units: u.units, key: `${key}:${m}` });
      if (!r.ok) { warnings.push(`${m} skipped: ${r.reason}`); continue; }
      reservation = r.id;
    }
    const settle = async (o: "consumed" | "not_consumed" | "uncertain") => { if (reservation && deps.spend) await deps.spend.settle(reservation, o).catch(() => warnings.push(`${m} settle failed`)); };
    try {
      if (m === "elevenlabs:eleven_multilingual_v2") {
        const r = await timedFetch(deps.fetch, `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(env.ELEVENLABS_NARRATION_VOICE!)}?output_format=mp3_44100_128`, {
          method: "POST", headers: { "xi-api-key": env.ELEVENLABS_API_KEY!, "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text: args.text, model_id: "eleven_multilingual_v2" }),
        }, ms);
        if (!r.ok) { await settle("not_consumed"); warnings.push(`elevenlabs ${r.status}${isTransient(r.status) ? " (transient)" : ""}`); continue; }
        const audio = new Uint8Array(await r.arrayBuffer());
        try { validateAudio(audio, r.headers.get("content-type"), "mp3"); } catch (e) { await settle("consumed"); warnings.push(`elevenlabs bad audio: ${(e as AudioIntegrityError).code}`); continue; }
        await settle("consumed");
        return { ok: true, audio, contentType: "audio/mpeg", provider: "elevenlabs", model, transcript: null, warnings };
      } else if (m === "openai:gpt-realtime-2.1-mini") {
        const open = await deps.connectRealtime!(REALTIME_VOICE[args.voice] ?? "alloy");
        const r = await runRealtime(open, args.text, REALTIME_VOICE[args.voice] ?? "alloy", { timeoutMs: ms });
        if (r.status !== "completed") { await settle(r.responseId ? "uncertain" : "not_consumed"); warnings.push(`realtime rejected: ${r.reason}`); continue; }
        await settle("consumed");
        return { ok: true, audio: pcm16ToWav(r.pcm), contentType: "audio/wav", provider: "openai-realtime", model, transcript: r.transcript, warnings };
      } else if (m === "openai:tts-1" && usable("openai:tts-1", args.today)) {
        const r = await timedFetch(deps.fetch, "https://api.openai.com/v1/audio/speech", {
          method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "tts-1", input: args.text, voice: args.voice, response_format: "mp3" }),
        }, ms);
        if (!r.ok) { await settle("not_consumed"); warnings.push(`openai-tts ${r.status}`); continue; }
        const audio = new Uint8Array(await r.arrayBuffer());
        try { validateAudio(audio, r.headers.get("content-type"), "mp3"); } catch (e) { await settle("consumed"); warnings.push(`openai-tts bad audio: ${(e as AudioIntegrityError).code}`); continue; }
        await settle("consumed");
        return { ok: true, audio, contentType: "audio/mpeg", provider: "openai-tts-legacy", model, transcript: null, warnings };
      }
    } catch (e) {
      // a timeout or network loss after sending may still be billed
      await settle("uncertain");
      warnings.push(`${m} ${(e as Error).name === "AbortError" ? "timeout" : (e as Error).message}`);
    }
  }
  return { ok: false, fallback: "browser", reason: "all_providers_failed", warnings };
}

/** Edge wiring: mint a short-lived client secret per narration, then open the authenticated socket. */
export function realtimeConnector(fetchFn: typeof fetch, apiKey: string | undefined, mint: (f: typeof fetch, k: string | undefined, v: string) => Promise<{ value: string }>, factory: (secret: string) => () => SocketLike) {
  return async (voice: string) => factory((await mint(fetchFn, apiKey, voice)).value);
}
