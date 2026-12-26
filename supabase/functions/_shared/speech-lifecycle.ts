/**
 * Emergency speech-model lifecycle guard (hotfix, independent of the educational-audio feature branch).
 * Dates from the OpenAI deprecations page, checked 26 Dec 2026:
 * https://developers.openai.com/api/docs/deprecations
 * A retired model is never called. Unknown models are allowed (the guard only blocks what is documented).
 */
export const RETIREMENTS: Record<string, { shutdown: string; replacement: string }> = {
  "tts-1": { shutdown: "2027-01-06", replacement: "gpt-realtime-2.1-mini" },
  "tts-1-hd": { shutdown: "2027-01-06", replacement: "gpt-realtime-2.1-mini" },
  "gpt-4o-mini-tts": { shutdown: "2027-01-06", replacement: "gpt-realtime-2.1-mini" },
  "gpt-realtime": { shutdown: "2027-01-20", replacement: "gpt-realtime-2.1" },
  "gpt-realtime-mini": { shutdown: "2027-01-20", replacement: "gpt-realtime-2.1-mini" },
  "gpt-4o-realtime": { shutdown: "2027-01-20", replacement: "gpt-realtime-2.1" },
  "whisper-1": { shutdown: "2027-02-26", replacement: "gpt-live-transcribe or gpt-transcribe" },
  "gpt-4o-transcribe": { shutdown: "2027-02-26", replacement: "gpt-live-transcribe or gpt-transcribe" },
  "gpt-4o-mini-transcribe": { shutdown: "2027-02-26", replacement: "gpt-live-transcribe or gpt-transcribe" },
  "gpt-4o-transcribe-diarize": { shutdown: "2027-02-26", replacement: "gpt-live-transcribe or gpt-transcribe" },
};

/** Base id without a dated snapshot suffix (e.g. gpt-4o-mini-tts-2025-12-15 -> gpt-4o-mini-tts). */
export function baseModel(id: string): string {
  return id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

/** UTC calendar date, YYYY-MM-DD. Overridable for tests and drills via SPEECH_LIFECYCLE_TODAY. */
export function today(env: { get(k: string): string | undefined } = Deno.env): string {
  const forced = env.get("SPEECH_LIFECYCLE_TODAY");
  if (forced && /^\d{4}-\d{2}-\d{2}$/.test(forced)) return forced;
  return new Date().toISOString().slice(0, 10);
}

/** True when the model's documented shutdown date has been reached (inclusive). */
export function isRetired(model: string, on: string): boolean {
  const r = RETIREMENTS[baseModel(model)];
  return !!r && on >= r.shutdown;
}

/**
 * Days of safety margin: with SPEECH_LIFECYCLE_MARGIN_DAYS=n the guard blocks n days before the documented date,
 * so an earlier-than-announced provider cut-off does not produce errors. Default 0.
 */
export function isRetiredWithMargin(model: string, on: string, marginDays: number): boolean {
  const d = new Date(on + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + Math.max(0, Math.min(30, marginDays | 0)));
  return isRetired(model, d.toISOString().slice(0, 10));
}

export function guardModel(model: string, env: { get(k: string): string | undefined } = Deno.env): boolean {
  const margin = Number(env.get("SPEECH_LIFECYCLE_MARGIN_DAYS") ?? "0");
  return !isRetiredWithMargin(model, today(env), Number.isFinite(margin) ? margin : 0);
}

/** A provider answer that says the model no longer exists (defence in depth if a shutdown comes early). */
export function looksLikeRetiredModelError(status: number, body: string): boolean {
  return (status === 404 || status === 400 || status === 410) && /model|deprecat|not\s*found|does not exist|decommission/i.test(body);
}

/**
 * Transcription model for voice-stt (follow-up to the lifecycle guard; whisper-1 shuts down 2027-02-26).
 * - whisper-1 while it is not retired, unless SPEECH_STT_PREFER=gpt-transcribe;
 * - gpt-transcribe only when SPEECH_STT_GPT_TRANSCRIBE=enabled (an explicit switch, to be set only after a staging
 *   test); otherwise null, so no OpenAI call is made and the existing error path is used (fail closed).
 * OpenAI documents gpt-transcribe on /v1/audio/transcriptions with JSON output; the {text} field is read as before.
 */
export function transcriptionModel(env: { get(k: string): string | undefined } = Deno.env): "whisper-1" | "gpt-transcribe" | null {
  const preferNew = env.get("SPEECH_STT_PREFER") === "gpt-transcribe";
  const newEnabled = env.get("SPEECH_STT_GPT_TRANSCRIBE") === "enabled";
  if (!preferNew && guardModel("whisper-1", env)) return "whisper-1";
  return newEnabled ? "gpt-transcribe" : null;
}
