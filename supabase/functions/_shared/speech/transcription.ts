/**
 * Transcription model selection (A1.17). whisper-1, gpt-4o-transcribe, gpt-4o-mini-transcribe and
 * gpt-4o-transcribe-diarize shut down on 2027-02-26 (OpenAI deprecations page, read 26 Dec 2026); the documented
 * replacement for file transcription is gpt-transcribe. Until the author has evaluated gpt-transcribe in staging,
 * whisper-1 stays first; SPEECH_STT_PREFER=gpt-transcribe switches the order; after the shutdown the registry blocks
 * whisper-1 and gpt-transcribe is used automatically (better than a hard failure).
 */
import { firstUsable } from "./registry.ts";
export function transcriptionModel(today: string, prefer?: string): string | null {
  const order = prefer === "gpt-transcribe" ? ["openai:gpt-transcribe", "openai:whisper-1"] : ["openai:whisper-1", "openai:gpt-transcribe"];
  const id = firstUsable(order, today);
  return id ? id.split(":")[1] : null;
}
