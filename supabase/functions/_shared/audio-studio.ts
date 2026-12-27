/** Pure helpers for the Audio Production Studio (v0.8). No I/O. */
export const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const TRACK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,80}$/;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** v0.8 author decision: every recording is a single instance; repetition comes from the player or the teacher. */
export const REPETITION_POLICIES = ["single_instance_learner_replay", "single_instance_teacher_plays_twice", "single_instance_teacher_plays_once"] as const;
export const checkTrackId = (v: unknown): v is string => typeof v === "string" && TRACK_RE.test(v) && !v.includes("..");
export const checkSlug = (v: unknown): v is string => typeof v === "string" && SLUG_RE.test(v);
/** Stable, human-readable slug for a QR code or printed link: never changes when a new take is published. */
export function stableSlug(bookId: string, trackId: string): string {
  return `${bookId}-${trackId}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}
export function publicPath(bookId: string, trackId: string, speed: string, version: number, kind: "mp3" | "wav"): string {
  if (!ID_RE.test(bookId) || !checkTrackId(trackId) || !["normal", "slow"].includes(speed) || !Number.isInteger(version) || version < 1) throw new Error("invalid publication path parts");
  return `${bookId}/${trackId}/${speed}-v${version}.${kind}`;
}
