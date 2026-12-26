/**
 * Provider-independent speech routing for three separate use cases:
 *  - narration: general read-aloud of book text. May fall back to another provider, and finally to the
 *    user's device voice. Never blocks reading.
 *  - educational: fixed textbook recordings. NEVER generated on demand for learners: only approved, stored,
 *    checksummed recordings are served. If none exists, the learner gets the script and no audio.
 *  - tutoring: interactive conversation. Realtime first; on failure, text-only reply (no silent provider switch
 *    that changes the voice mid-conversation).
 */
import { lifecycle, type UseCase } from "./registry.ts";

export interface Candidate { model: string; enabled: boolean } // enabled = key configured AND operator flag on

export type Plan =
  | { kind: "serve_stored"; note: string }
  | { kind: "generate"; attempts: string[]; warnings: string[]; degrade: "browser" | "text_only" | "script_only" }
  | { kind: "degrade"; to: "browser" | "text_only" | "script_only"; reason: string; warnings: string[] };

export const POLICY: Record<UseCase, { order: string[]; degrade: "browser" | "text_only" | "script_only"; generateOnDemand: boolean }> = {
  narration: { order: ["elevenlabs:eleven_multilingual_v2", "openai:gpt-realtime-2.1-mini", "openai:tts-1"], degrade: "browser", generateOnDemand: true },
  educational: { order: [], degrade: "script_only", generateOnDemand: false },
  tutoring: { order: ["openai:gpt-realtime-2.1-mini", "elevenlabs:eleven_turbo_v2_5"], degrade: "text_only", generateOnDemand: true },
};

/** v0.7: no budget flag here any more; spending is decided per provider by the database (spend.ts). */
export function planSpeech(useCase: UseCase, candidates: Candidate[], today: string): Plan {
  const p = POLICY[useCase];
  if (!p.generateOnDemand) return { kind: "serve_stored", note: "educational audio is served only from approved stored versions" };
  const warnings: string[] = [];
  const attempts: string[] = [];
  for (const m of p.order) {
    const c = candidates.find((x) => x.model === m);
    const lc = lifecycle(m, today);
    if (lc.state === "warn") warnings.push(`${m} shuts down in ${lc.daysLeft} days`);
    if (!c?.enabled) continue;
    if (lc.state === "blocked" || lc.state === "unknown") { warnings.push(`${m} skipped: ${lc.state}`); continue; }
    attempts.push(m);
  }
  if (!attempts.length) return { kind: "degrade", to: p.degrade, reason: "no_usable_provider", warnings };
  return { kind: "generate", attempts, warnings, degrade: p.degrade };
}

/** Cache key over everything that changes the audio. @deprecated use cache.ts narrationCacheKey (scoped). */
export async function cacheKey(parts: { model: string; voice: string; speed: number; lang: string; text: string }): Promise<string> {
  const s = [parts.model, parts.voice, parts.speed.toFixed(2), parts.lang, parts.text.normalize("NFC")].join("\u241f");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Retry only on transient provider errors; never on quota, auth or bad input. */
export function isTransient(status: number | null, errorCode?: string): boolean {
  if (status === null) return true; // network
  if (errorCode === "insufficient_quota" || errorCode === "billing_not_active") return false;
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}
