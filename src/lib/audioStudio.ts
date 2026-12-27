/**
 * Audio Production Studio client helpers (v0.8): word-level comparison of the reference script with a recognition
 * transcript, stable playback links, and the single entry point to the edu-audio Edge Function.
 */
import { supabase } from "@/integrations/supabase/client";

export type DiffOp = { op: "same" | "missing" | "extra" | "changed"; ref?: string; hyp?: string };

/** Lower-cases and strips punctuation, keeping German letters (ä ö ü ß) and digits. */
export function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/\|\s*\*\*[^*]+:\*\*/g, " ") // speaker labels of the course dialogue format
    .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Word alignment (Levenshtein over words) between the reference script and a transcript. "missing" = in the script,
 * not heard; "extra" = heard, not in the script; "changed" = substitution. Umlaut differences (Mädchen/Madchen) are
 * real differences and are reported as "changed".
 */
export function wordDiff(reference: string, hypothesis: string): DiffOp[] {
  const a = words(reference), b = words(hypothesis);
  const n = a.length, m = b.length;
  const d: number[][] = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  const out: DiffOp[] = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      out.push(a[i - 1] === b[j - 1] ? { op: "same", ref: a[i - 1], hyp: b[j - 1] } : { op: "changed", ref: a[i - 1], hyp: b[j - 1] });
      i--; j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) { out.push({ op: "missing", ref: a[i - 1] }); i--; }
    else { out.push({ op: "extra", hyp: b[j - 1] }); j--; }
  }
  return out.reverse();
}

export function diffSummary(ops: DiffOp[]): { words: number; errors: number; wer: number } {
  const ref = ops.filter((o) => o.op !== "extra").length;
  const errors = ops.filter((o) => o.op !== "same").length;
  return { words: ref, errors, wer: ref ? errors / ref : 0 };
}

/** The printed/QR link for a track. It names the track, never a file or a version, so it survives re-recording. */
export function stablePlaybackUrl(slug: string, origin = typeof window !== "undefined" ? window.location.origin : "https://scrolllibrary.org"): string {
  if (!/^[a-z0-9][a-z0-9-]{2,80}$/.test(slug)) throw new Error("invalid slug");
  return `${origin}/listen/${slug}`;
}

export const REPETITION_LABEL: Record<string, string> = {
  single_instance_learner_replay: "One recording. Learners replay it as often as they like.",
  single_instance_teacher_plays_twice: "One recording. The examiner plays it twice, with a pause between.",
  single_instance_teacher_plays_once: "One recording. The examiner plays it once.",
};

export type StudioAction =
  | "upsert_book" | "upsert_chapter" | "upsert_character" | "import_script" | "enqueue" | "cancel_job" | "run_next"
  | "upload_human" | "submit_review" | "reject" | "adjudicate" | "pronunciation" | "approve" | "withdraw" | "publish"
  | "signed_url" | "record_verification" | "generate";

/** Every Studio write goes through the edu-audio Edge Function, which checks the admin role on the server. */
export async function studio<T = Record<string, unknown>>(action: StudioAction, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("edu-audio", { body: { ...body, action } });
  if (error) {
    let detail = error.message;
    try { const ctx = (error as { context?: Response }).context; if (ctx) { const j = await ctx.json(); detail = j.reason ?? j.error ?? detail; } } catch { /* keep message */ }
    throw new Error(detail);
  }
  return data as T;
}

export async function fileToBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Peak envelope for a waveform display (one value per bucket, 0..1). */
export function peaks(samples: Float32Array, buckets: number): number[] {
  const out: number[] = [];
  const size = Math.max(1, Math.floor(samples.length / buckets));
  for (let b = 0; b < buckets; b++) {
    let max = 0;
    for (let i = b * size; i < Math.min(samples.length, (b + 1) * size); i++) max = Math.max(max, Math.abs(samples[i]));
    out.push(max);
  }
  return out;
}
