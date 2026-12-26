/**
 * General narration through the provider-independent router.
 * Order (POLICY.narration): ElevenLabs -> OpenAI Realtime -> legacy OpenAI speech (until its shutdown)
 * -> degrade to the device voice. A provider is "enabled" only when its key is configured AND the
 * operator flag for it is on, so nothing new is called until the author switches it on in staging.
 */
import { planSpeech, isTransient } from "./router.ts";
import { runRealtime, pcm16ToWav, type SocketLike } from "./realtime.ts";

export const REALTIME_VOICE: Record<string, string> = { alloy: "alloy", echo: "echo", shimmer: "shimmer", nova: "coral", onyx: "ash", fable: "sage" };

export interface NarrationEnv {
  OPENAI_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_NARRATION_VOICE?: string; // a voice id from the ElevenLabs account
  SPEECH_ENABLE_ELEVENLABS?: string; // "enabled"
  SPEECH_ENABLE_REALTIME?: string; // "enabled"
  SPEECH_ENABLE_LEGACY_OPENAI?: string; // "enabled" (default on until shutdown)
}

export type NarrationResult =
  | { ok: true; audio: Uint8Array; contentType: string; provider: string; transcript: string | null; warnings: string[] }
  | { ok: false; fallback: "browser"; reason: string; warnings: string[] };

export async function synthesizeNarration(
  args: { text: string; voice: string; today: string },
  env: NarrationEnv,
  deps: { fetch: typeof fetch; openRealtime?: () => SocketLike },
): Promise<NarrationResult> {
  const on = (v?: string) => v === "enabled";
  const plan = planSpeech("narration", [
    { model: "elevenlabs:eleven_multilingual_v2", enabled: !!env.ELEVENLABS_API_KEY && !!env.ELEVENLABS_NARRATION_VOICE && on(env.SPEECH_ENABLE_ELEVENLABS) },
    { model: "openai:gpt-realtime-2.1-mini", enabled: !!env.OPENAI_API_KEY && on(env.SPEECH_ENABLE_REALTIME) && !!deps.openRealtime },
    { model: "openai:tts-1", enabled: !!env.OPENAI_API_KEY && env.SPEECH_ENABLE_LEGACY_OPENAI !== "disabled" },
  ], args.today, true);
  if (plan.kind !== "generate") return { ok: false, fallback: "browser", reason: plan.kind === "degrade" ? plan.reason : "not_generated", warnings: plan.kind === "degrade" ? plan.warnings : [] };
  const warnings = [...plan.warnings];
  for (const m of plan.attempts) {
    try {
      if (m === "elevenlabs:eleven_multilingual_v2") {
        const r = await deps.fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(env.ELEVENLABS_NARRATION_VOICE!)}?output_format=mp3_44100_128`, {
          method: "POST",
          headers: { "xi-api-key": env.ELEVENLABS_API_KEY!, "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text: args.text, model_id: "eleven_multilingual_v2" }),
        });
        if (r.ok) return { ok: true, audio: new Uint8Array(await r.arrayBuffer()), contentType: "audio/mpeg", provider: "elevenlabs", transcript: null, warnings };
        warnings.push(`elevenlabs ${r.status}`);
        if (!isTransient(r.status)) continue;
      } else if (m === "openai:gpt-realtime-2.1-mini") {
        const r = await runRealtime(deps.openRealtime!, args.text, REALTIME_VOICE[args.voice] ?? "alloy");
        if (!r.error && r.done && r.pcm.length > 0) return { ok: true, audio: pcm16ToWav(r.pcm), contentType: "audio/wav", provider: "openai-realtime", transcript: r.transcript, warnings };
        warnings.push(`realtime ${r.error ?? "empty"}`);
      } else if (m === "openai:tts-1") {
        const r = await deps.fetch("https://api.openai.com/v1/audio/speech", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "tts-1", input: args.text, voice: args.voice, response_format: "mp3" }),
        });
        if (r.ok) return { ok: true, audio: new Uint8Array(await r.arrayBuffer()), contentType: "audio/mpeg", provider: "openai-tts-legacy", transcript: null, warnings };
        warnings.push(`openai-tts ${r.status}`);
      }
    } catch (e) {
      warnings.push(`${m} ${(e as Error).message}`);
    }
  }
  return { ok: false, fallback: "browser", reason: "all_providers_failed", warnings };
}
