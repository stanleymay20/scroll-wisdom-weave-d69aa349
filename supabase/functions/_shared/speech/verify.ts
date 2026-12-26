/**
 * Exact-script verification for fixed educational recordings.
 * A recording may be approved only if (1) the provider's own transcript, when it gives one,
 * and (2) an independent speech-recognition transcript both match the approved script after
 * normalisation, and (3) a named person has passed pronunciation review and approved it.
 * Automatic checks can only ever block; they can never approve on their own.
 */
export function normalise(s: string): string[] {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[„“”"«»‚‘’'`]/g, "")
    .replace(/[–—-]/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Word error rate by Levenshtein distance over words. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const r = normalise(reference), h = normalise(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) {
    for (let j = 1; j <= h.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
  }
  return d[r.length][h.length] / r.length;
}

export interface ScriptCheck {
  providerTranscript: string | null; // e.g. Realtime output_audio_transcript; null if the provider gives none
  asrTranscript: string | null; // independent recogniser; null = not run (blocks)
  asrModel: string | null;
}

export interface PronunciationReview {
  reviewer: string | null; // named person
  verdict: "pass" | "fail" | null;
  notes?: string;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: "provider_transcript_mismatch" | "asr_missing" | "asr_mismatch" | "pronunciation_not_reviewed" | "pronunciation_failed"; detail: string };

/**
 * Exact means: normalised word sequence identical (WER 0) for the provider transcript.
 * ASR systems mishear short or rare items, so ASR may differ only up to `asrTolerance`;
 * any ASR difference must still be cleared by the human pronunciation review.
 */
export function verifyEducationalTake(script: string, c: ScriptCheck, review: PronunciationReview, asrTolerance = 0.15): VerifyResult {
  if (c.providerTranscript !== null) {
    const w = wordErrorRate(script, c.providerTranscript);
    if (w > 0) return { ok: false, reason: "provider_transcript_mismatch", detail: `provider said something else (WER ${w.toFixed(2)})` };
  }
  if (c.asrTranscript === null) return { ok: false, reason: "asr_missing", detail: "no independent recognition run" };
  const a = wordErrorRate(script, c.asrTranscript);
  if (a > asrTolerance) return { ok: false, reason: "asr_mismatch", detail: `independent recognition differs (WER ${a.toFixed(2)}, ${c.asrModel ?? "unknown model"})` };
  if (!review.reviewer || !review.verdict) return { ok: false, reason: "pronunciation_not_reviewed", detail: "a named person must review pronunciation" };
  if (review.verdict !== "pass") return { ok: false, reason: "pronunciation_failed", detail: review.notes ?? "failed human review" };
  return { ok: true };
}
