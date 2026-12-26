/**
 * Speech model lifecycle registry (provider-independent).
 * Facts as published by the providers and read on 26 Dec 2026; re-check before release.
 * - OpenAI deprecations page: tts-1, tts-1-hd, gpt-4o-mini-tts (all snapshots) shut down 2027-01-06;
 *   recommended replacement gpt-realtime-2.1-mini (Realtime API, not /v1/audio/speech).
 * - OpenAI changelog: whisper-1 and gpt-4o(-mini)-transcribe shut down 2027-02-26.
 */
export type UseCase = "narration" | "educational" | "tutoring";
export type Provider = "openai" | "elevenlabs" | "browser";
export type Api = "audio.speech" | "realtime" | "elevenlabs.tts" | "elevenlabs.dialogue" | "audio.transcriptions" | "elevenlabs.stt" | "browser";

export interface ModelEntry {
  id: string; // provider:model
  provider: Provider;
  api: Api;
  kind: "tts" | "stt" | "conversational";
  shutdown?: string; // ISO date
  replacement?: string;
  source: string;
}

export const REGISTRY: ModelEntry[] = [
  { id: "openai:tts-1", provider: "openai", api: "audio.speech", kind: "tts", shutdown: "2027-01-06", replacement: "openai:gpt-realtime-2.1-mini", source: "https://developers.openai.com/api/docs/deprecations" },
  { id: "openai:tts-1-hd", provider: "openai", api: "audio.speech", kind: "tts", shutdown: "2027-01-06", replacement: "openai:gpt-realtime-2.1-mini", source: "https://developers.openai.com/api/docs/deprecations" },
  { id: "openai:gpt-4o-mini-tts", provider: "openai", api: "audio.speech", kind: "tts", shutdown: "2027-01-06", replacement: "openai:gpt-realtime-2.1-mini", source: "https://developers.openai.com/api/docs/deprecations" },
  { id: "openai:gpt-realtime-2.1-mini", provider: "openai", api: "realtime", kind: "conversational", source: "https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini" },
  { id: "openai:whisper-1", provider: "openai", api: "audio.transcriptions", kind: "stt", shutdown: "2027-02-26", replacement: "openai:gpt-transcribe", source: "https://developers.openai.com/api/docs/changelog" },
  { id: "elevenlabs:eleven_multilingual_v2", provider: "elevenlabs", api: "elevenlabs.tts", kind: "tts", source: "https://elevenlabs.io/docs/api-reference/text-to-speech/convert" },
  { id: "elevenlabs:eleven_turbo_v2_5", provider: "elevenlabs", api: "elevenlabs.tts", kind: "tts", source: "https://elevenlabs.io/docs/api-reference/text-to-speech/convert" },
  { id: "elevenlabs:eleven_v3", provider: "elevenlabs", api: "elevenlabs.dialogue", kind: "tts", source: "https://elevenlabs.io/docs/api-reference/text-to-dialogue/convert" },
  { id: "browser:speechSynthesis", provider: "browser", api: "browser", kind: "tts", source: "Web Speech API (device voice)" },
];

export type LifecycleState = "ok" | "warn" | "blocked" | "unknown";

/** warn = within `warnDays` of shutdown; blocked = on or after shutdown; unknown = not in registry (fail closed). */
export function lifecycle(id: string, today: string, warnDays = 45): { state: LifecycleState; daysLeft: number | null; entry?: ModelEntry } {
  const entry = REGISTRY.find((m) => m.id === id);
  if (!entry) return { state: "unknown", daysLeft: null };
  if (!entry.shutdown) return { state: "ok", daysLeft: null, entry };
  const days = Math.round((Date.parse(entry.shutdown + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
  if (days <= 0) return { state: "blocked", daysLeft: days, entry };
  return { state: days <= warnDays ? "warn" : "ok", daysLeft: days, entry };
}

/** Models a caller may use today: never unknown or blocked. */
export function usable(id: string, today: string): boolean {
  const s = lifecycle(id, today).state;
  return s === "ok" || s === "warn";
}

/** Scan source text for model identifiers that are deprecated (for CI). */
export function findDeprecatedReferences(files: Record<string, string>, today: string): { file: string; model: string; state: LifecycleState; line: number }[] {
  const out: { file: string; model: string; state: LifecycleState; line: number }[] = [];
  const ids = REGISTRY.filter((m) => m.shutdown).map((m) => m.id.split(":")[1]);
  for (const [file, text] of Object.entries(files)) {
    if (file.includes("speech/registry")) continue;
    text.split("\n").forEach((l, i) => {
      for (const id of ids) {
        const re = new RegExp(`["'\`]${id.replace(/[.-]/g, (c) => "\\" + c)}["'\`]`);
        if (re.test(l)) {
          const st = lifecycle("openai:" + id, today).state;
          if (st !== "ok") out.push({ file, model: id, state: st, line: i + 1 });
        }
      }
    });
  }
  return out;
}
