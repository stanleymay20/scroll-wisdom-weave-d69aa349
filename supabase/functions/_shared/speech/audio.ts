/**
 * Audio integrity (A1.18): check that a provider really returned audio of the declared type, and assemble
 * multi-segment takes correctly. Pure functions over bytes; no Deno or Node APIs.
 */
export type AudioKind = "mp3" | "wav" | "unknown";

export function sniff(b: Uint8Array): AudioKind {
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45) return "wav";
  if (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return "mp3"; // ID3v2 tag
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return "mp3"; // MPEG frame sync
  return "unknown";
}

/** Size of a leading ID3v2 tag (0 if none). */
export function id3v2Length(b: Uint8Array): number {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  const footer = (b[5] & 0x10) ? 10 : 0;
  return 10 + size + footer;
}

const BITRATES_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Walk MPEG Layer III frames; returns frame count and whether the walk reached the end cleanly. */
export function mp3Frames(b: Uint8Array): { frames: number; clean: boolean; firstFrameAt: number } {
  let i = id3v2Length(b), frames = 0;
  const first = i;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) break;
    const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3, br = (b[i + 2] >> 4) & 15, sr = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
    if (layer !== 1 || ver === 1 || sr === 3 || br === 0 || br === 15) break; // only Layer III, valid fields
    const kbps = ver === 3 ? BITRATES_V1L3[br] : BITRATES_V2L3[br];
    const rate = RATES[ver][sr];
    const len = Math.floor(((ver === 3 ? 144000 : 72000) * kbps) / rate) + pad;
    if (len < 4) break;
    i += len; frames++;
  }
  // a trailing ID3v1 tag ("TAG", 128 bytes) is allowed
  const rest = b.length - i;
  const clean = rest === 0 || (rest === 128 && b[i] === 0x54 && b[i + 1] === 0x41 && b[i + 2] === 0x47);
  return { frames, clean, firstFrameAt: first };
}

export class AudioIntegrityError extends Error { constructor(public code: string, message: string) { super(message); } }

/** Validate one provider response body against its declared Content-Type. */
export function validateAudio(body: Uint8Array, contentType: string | null, expected: "mp3" | "wav"): void {
  const ct = (contentType ?? "").split(";")[0].trim().toLowerCase();
  const okType = expected === "mp3" ? ["audio/mpeg", "audio/mp3"].includes(ct) : ["audio/wav", "audio/x-wav", "audio/wave"].includes(ct);
  if (!okType) throw new AudioIntegrityError("content_type", `expected ${expected}, provider declared "${ct || "none"}"`);
  if (body.length < 64) throw new AudioIntegrityError("too_short", `audio body has ${body.length} bytes`);
  const k = sniff(body);
  if (k !== expected) throw new AudioIntegrityError("magic", `body is ${k}, not ${expected}`);
  if (k === "mp3") {
    const f = mp3Frames(body);
    if (f.frames < 2) throw new AudioIntegrityError("no_frames", "no decodable MP3 frames");
    if (!f.clean) throw new AudioIntegrityError("truncated", `MP3 frame walk stopped early after ${f.frames} frames`);
  } else {
    const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const dataLen = v.getUint32(40, true);
    if (dataLen + 44 > body.length) throw new AudioIntegrityError("truncated", "WAV data chunk longer than the body");
  }
}

/** Join MP3 segments: keep the first segment's ID3v2 tag, strip leading tags of later segments, drop ID3v1 trailers. */
export function concatMp3(parts: Uint8Array[]): Uint8Array {
  if (!parts.length) throw new AudioIntegrityError("empty", "no segments");
  const pieces = parts.map((p, i) => {
    const s = i === 0 ? 0 : id3v2Length(p);
    let e = p.length;
    if (e - s >= 128 && p[e - 128] === 0x54 && p[e - 127] === 0x41 && p[e - 126] === 0x47) e -= 128;
    return p.subarray(s, e);
  });
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of pieces) { out.set(p, o); o += p.length; }
  return out;
}

/** Join WAV segments with identical format into one file (one header, one data chunk). */
export function concatWav(parts: Uint8Array[]): Uint8Array {
  if (!parts.length) throw new AudioIntegrityError("empty", "no segments");
  const fmt = (p: Uint8Array) => Array.from(p.subarray(20, 36)).join(",");
  const f0 = fmt(parts[0]);
  if (parts.some((p) => sniff(p) !== "wav" || fmt(p) !== f0)) throw new AudioIntegrityError("format_mismatch", "WAV segments differ in format");
  const datas = parts.map((p) => p.subarray(44, 44 + new DataView(p.buffer, p.byteOffset, p.byteLength).getUint32(40, true)));
  const len = datas.reduce((n, d) => n + d.length, 0);
  const out = new Uint8Array(44 + len);
  out.set(parts[0].subarray(0, 44), 0);
  const v = new DataView(out.buffer);
  v.setUint32(4, 36 + len, true); v.setUint32(40, len, true);
  let o = 44;
  for (const d of datas) { out.set(d, o); o += d.length; }
  return out;
}
