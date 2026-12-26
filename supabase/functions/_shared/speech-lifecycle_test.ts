import { assert, assertEquals, assertFalse } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { baseModel, guardModel, isRetired, isRetiredWithMargin, looksLikeRetiredModelError, RETIREMENTS, today, transcriptionModel } from "./speech-lifecycle.ts";

const env = (m: Record<string, string>) => ({ get: (k: string) => m[k] });

Deno.test("documented shutdown dates (OpenAI deprecations page, checked 2026-12-26)", () => {
  assertEquals(RETIREMENTS["tts-1"].shutdown, "2027-01-06");
  assertEquals(RETIREMENTS["gpt-4o-mini-tts"].shutdown, "2027-01-06");
  assertEquals(RETIREMENTS["gpt-realtime-mini"].shutdown, "2027-01-20");
  assertEquals(RETIREMENTS["whisper-1"].shutdown, "2027-02-26");
});
Deno.test("retired on and after the shutdown day, not before", () => {
  assertFalse(isRetired("tts-1", "2027-01-05"));
  assert(isRetired("tts-1", "2027-01-06"));
  assert(isRetired("tts-1-hd", "2027-03-01"));
  assertFalse(isRetired("whisper-1", "2027-02-25"));
  assert(isRetired("whisper-1", "2027-02-26"));
});
Deno.test("dated snapshots map to their base model; unknown models are not blocked", () => {
  assertEquals(baseModel("gpt-4o-mini-tts-2025-12-15"), "gpt-4o-mini-tts");
  assert(isRetired("gpt-4o-mini-tts-2025-12-15", "2027-01-06"));
  assertFalse(isRetired("gpt-realtime-2.1-mini", "2030-01-01"));
  assertFalse(isRetired("eleven_multilingual_v2", "2030-01-01"));
});
Deno.test("safety margin blocks early; margin is bounded", () => {
  assert(isRetiredWithMargin("tts-1", "2027-01-03", 3));
  assertFalse(isRetiredWithMargin("tts-1", "2027-01-03", 2));
  assertFalse(isRetiredWithMargin("tts-1", "2026-11-01", 999)); // capped at 30 days
});
Deno.test("guardModel reads the drill date and margin from the environment", () => {
  assert(guardModel("tts-1", env({ SPEECH_LIFECYCLE_TODAY: "2027-01-05" })));
  assertFalse(guardModel("tts-1", env({ SPEECH_LIFECYCLE_TODAY: "2027-01-06" })));
  assertFalse(guardModel("tts-1", env({ SPEECH_LIFECYCLE_TODAY: "2027-01-01", SPEECH_LIFECYCLE_MARGIN_DAYS: "7" })));
  assertEquals(today(env({ SPEECH_LIFECYCLE_TODAY: "garbage" })).length, 10);
});
Deno.test("provider error that names the model is treated as retirement; ordinary errors are not", () => {
  assert(looksLikeRetiredModelError(404, '{"error":{"message":"The model `tts-1` does not exist"}}'));
  assert(looksLikeRetiredModelError(400, '{"error":{"code":"model_not_found"}}'));
  assertFalse(looksLikeRetiredModelError(400, '{"error":{"message":"input too long"}}'));
  assertFalse(looksLikeRetiredModelError(500, "model overloaded"));
});

Deno.test("transcription model: whisper-1 before 26 Feb 2027, gpt-transcribe after it only when explicitly enabled", () => {
  assertEquals(transcriptionModel(env({ SPEECH_LIFECYCLE_TODAY: "2027-02-25" })), "whisper-1");
  assertEquals(transcriptionModel(env({ SPEECH_LIFECYCLE_TODAY: "2027-02-26" })), null);
  assertEquals(transcriptionModel(env({ SPEECH_LIFECYCLE_TODAY: "2027-02-26", SPEECH_STT_GPT_TRANSCRIBE: "enabled" })), "gpt-transcribe");
  assertEquals(transcriptionModel(env({ SPEECH_LIFECYCLE_TODAY: "2027-01-10", SPEECH_STT_PREFER: "gpt-transcribe" })), null);
  assertEquals(transcriptionModel(env({ SPEECH_LIFECYCLE_TODAY: "2027-01-10", SPEECH_STT_PREFER: "gpt-transcribe", SPEECH_STT_GPT_TRANSCRIBE: "enabled" })), "gpt-transcribe");
  assertEquals(transcriptionModel(env({ SPEECH_LIFECYCLE_TODAY: "2027-02-20", SPEECH_LIFECYCLE_MARGIN_DAYS: "7" })), null);
});
