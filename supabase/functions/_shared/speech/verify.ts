/**
 * Exact-script verification for fixed educational recordings — v0.7.
 *
 * v0.6 passed a boolean `{ ok }` into the approval transition. v0.7 replaces it with persisted, checksum-bound
 * verification EVIDENCE (A1.5): the script checksum, the audio checksum, both transcripts, the word-level
 * discrepancies, a human adjudication for EVERY discrepancy (A1.7) and the pronunciation verdict, each by an
 * authenticated reviewer id. The database enforces the same rule (migration 20261227090000).
 * Automatic checks can only block; they can never approve.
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

export interface Discrepancy {
  index: number; // position in the discrepancy list
  source: "provider" | "asr";
  kind: "substitution" | "insertion" | "deletion";
  at: number; // word position in the script
  expected: string | null;
  heard: string | null;
}

/** Levenshtein alignment over normalised words, with the edit script. */
export function alignWords(reference: string, hypothesis: string, source: "provider" | "asr"): Discrepancy[] {
  const r = normalise(reference), h = normalise(hypothesis);
  const d = Array.from({ length: r.length + 1 }, (_, i) => Array.from({ length: h.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  const out: Omit<Discrepancy, "index">[] = [];
  let i = r.length, j = h.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1)) {
      if (r[i - 1] !== h[j - 1]) out.push({ source, kind: "substitution", at: i - 1, expected: r[i - 1], heard: h[j - 1] });
      i--; j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) { out.push({ source, kind: "deletion", at: i - 1, expected: r[i - 1], heard: null }); i--; }
    else { out.push({ source, kind: "insertion", at: i, expected: null, heard: h[j - 1] }); j--; }
  }
  return out.reverse().map((x, k) => ({ ...x, index: k }));
}

export function wordErrorRate(reference: string, hypothesis: string): number {
  const n = normalise(reference).length;
  const e = alignWords(reference, hypothesis, "asr").length;
  return n ? e / n : (normalise(hypothesis).length ? 1 : 0);
}

export interface Adjudication {
  discrepancyIndex: number;
  decision: "recogniser_error" | "genuine_error"; // recogniser_error = the audio is right, the ASR misheard
  reviewerId: string; // auth.users id of the person who listened
  note: string;
}

export interface VerificationEvidence {
  bookId: string; trackId: string; speed: "normal" | "slow"; version: number;
  textSha256: string; audioSha256: string;
  providerTranscript: string | null; asrTranscript: string; asrModel: string;
  discrepancies: Discrepancy[];
  adjudications: Adjudication[];
  pronunciation: { reviewerId: string; verdict: "pass" | "fail"; notes: string } | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** Build the discrepancy list from the transcripts. Provider mismatches are always genuine errors. */
export function discrepanciesFor(script: string, providerTranscript: string | null, asrTranscript: string): Discrepancy[] {
  const p = providerTranscript === null ? [] : alignWords(script, providerTranscript, "provider");
  const a = alignWords(script, asrTranscript, "asr");
  return [...p, ...a].map((x, k) => ({ ...x, index: k }));
}

export type Assessment = { ok: true } | { ok: false; reasons: string[] };

/**
 * Decide whether evidence allows approval of a stored track version. Mirrors the database trigger.
 * `track` is the stored row (its checksums), `script` the approved script text (to recompute discrepancies).
 */
export function assessEvidence(e: VerificationEvidence, track: { bookId: string; trackId: string; speed: string; version: number; textSha256: string; audioSha256: string | null }, script: string, approverId: string): Assessment {
  const reasons: string[] = [];
  if (e.bookId !== track.bookId || e.trackId !== track.trackId || e.speed !== track.speed || e.version !== track.version) reasons.push("evidence_for_other_version");
  if (!HEX64.test(e.textSha256) || e.textSha256 !== track.textSha256) reasons.push("script_checksum_mismatch");
  if (!track.audioSha256 || !HEX64.test(e.audioSha256) || e.audioSha256 !== track.audioSha256) reasons.push("audio_checksum_mismatch");
  if (!e.asrTranscript?.trim() || !e.asrModel?.trim()) reasons.push("asr_missing");
  const recomputed = discrepanciesFor(script, e.providerTranscript, e.asrTranscript ?? "");
  if (JSON.stringify(recomputed) !== JSON.stringify(e.discrepancies)) reasons.push("discrepancies_stale");
  for (const d of e.discrepancies) {
    if (d.source === "provider") { reasons.push(`provider_said_something_else:${d.index}`); continue; }
    const a = e.adjudications.filter((x) => x.discrepancyIndex === d.index);
    if (a.length !== 1) { reasons.push(`not_adjudicated:${d.index}`); continue; }
    if (!UUID.test(a[0].reviewerId) || !a[0].note.trim()) reasons.push(`adjudication_incomplete:${d.index}`);
    if (a[0].decision === "genuine_error") reasons.push(`genuine_error:${d.index}`);
  }
  if (e.adjudications.some((a) => !e.discrepancies.some((d) => d.index === a.discrepancyIndex))) reasons.push("adjudication_for_unknown_discrepancy");
  if (!e.pronunciation) reasons.push("pronunciation_not_reviewed");
  else {
    if (!UUID.test(e.pronunciation.reviewerId)) reasons.push("pronunciation_reviewer_not_authenticated");
    if (e.pronunciation.verdict !== "pass") reasons.push("pronunciation_failed");
  }
  if (!UUID.test(approverId)) reasons.push("approver_not_authenticated");
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

/** Stable checksum of the evidence record (stored with it; any later edit is detectable). */
export async function evidenceSha256(e: VerificationEvidence): Promise<string> {
  const canon = JSON.stringify(e, Object.keys(e).sort());
  const full = JSON.stringify([canon, e.discrepancies, e.adjudications, e.pronunciation]);
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(full));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- v0.6 API kept for callers; now only a pre-check, never sufficient for approval ----
export interface ScriptCheck { providerTranscript: string | null; asrTranscript: string | null; asrModel: string | null }
export interface PronunciationReview { reviewer: string | null; verdict: "pass" | "fail" | null; notes?: string }
export type VerifyResult = { ok: true; discrepancies: Discrepancy[] } | { ok: false; reason: string; detail: string; discrepancies: Discrepancy[] };
/** Pre-check before human review. ok:true only means "ready for adjudication", not "approved". */
export function verifyEducationalTake(script: string, c: ScriptCheck, _review?: PronunciationReview): VerifyResult {
  if (c.asrTranscript === null) return { ok: false, reason: "asr_missing", detail: "no independent recognition run", discrepancies: [] };
  const ds = discrepanciesFor(script, c.providerTranscript, c.asrTranscript);
  if (ds.some((d) => d.source === "provider")) return { ok: false, reason: "provider_transcript_mismatch", detail: "the provider's transcript differs from the script", discrepancies: ds };
  return { ok: true, discrepancies: ds };
}
