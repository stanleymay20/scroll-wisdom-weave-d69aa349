/**
 * Speech model lifecycle registry (provider-independent). v0.7: the data lives in models.json, the single
 * source shared with edu-audio.ts and scripts/check-speech-models.mjs (A1.13: no duplicated tables).
 */
import DATA from "./models.json" with { type: "json" };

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
  snapshots?: boolean; // dated snapshots (model-YYYY-MM-DD) share this entry's lifecycle
  source: string;
}

export const REGISTRY: ModelEntry[] = (DATA as { models: ModelEntry[] }).models;
export const REGISTRY_CHECKED_ON: string = (DATA as { checkedOn: string }).checkedOn;

/** Exact id, or a dated snapshot of an entry marked `snapshots` (e.g. openai:gpt-4o-mini-tts-2025-12-15). */
export function findModel(id: string): ModelEntry | undefined {
  const exact = REGISTRY.find((m) => m.id === id);
  if (exact) return exact;
  const m = id.match(/^(.*)-\d{4}-\d{2}-\d{2}$/);
  if (m) { const base = REGISTRY.find((e) => e.id === m[1] && e.snapshots); if (base) return base; }
  return undefined;
}

export type LifecycleState = "ok" | "warn" | "blocked" | "unknown";

/** warn = within `warnDays` of shutdown; blocked = on or after shutdown; unknown = not in registry (fail closed). */
export function lifecycle(id: string, today: string, warnDays = 45): { state: LifecycleState; daysLeft: number | null; entry?: ModelEntry } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return { state: "unknown", daysLeft: null };
  const entry = findModel(id);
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

/** For an edge function: the model to call for a capability today, first usable of the preferred list. */
export function firstUsable(ids: string[], today: string): string | null {
  return ids.find((id) => usable(id, today)) ?? null;
}
