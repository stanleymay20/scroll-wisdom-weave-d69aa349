import { describe, expect, it } from "vitest";
import { findDeprecatedReferences, lifecycle, usable } from "../../supabase/functions/_shared/speech/registry";
import { verifyEducationalTake, wordErrorRate } from "../../supabase/functions/_shared/speech/verify";
import { assembleRealtime, buildRealtimeEvents, pcm16ToWav, runRealtime, type SocketLike } from "../../supabase/functions/_shared/speech/realtime";
import { cacheKey, isTransient, planSpeech } from "../../supabase/functions/_shared/speech/router";
import { synthesizeNarration } from "../../supabase/functions/_shared/speech/narration";
import { buildRequests, GateError, idempotencyKey, parseDialogue, validateRequest } from "../../supabase/functions/_shared/edu-audio";

const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as GateError).code; } return "none"; };

describe("model lifecycle", () => {
  it("warns before and blocks on the documented shutdown date; unknown models fail closed", () => {
    expect(lifecycle("openai:tts-1", "2026-12-26")).toMatchObject({ state: "warn", daysLeft: 11 });
    expect(lifecycle("openai:tts-1", "2027-01-06").state).toBe("blocked");
    expect(usable("openai:tts-1", "2027-01-07")).toBe(false);
    expect(lifecycle("openai:whisper-1", "2026-12-26").state).toBe("ok");
    expect(lifecycle("openai:whisper-1", "2027-01-20").state).toBe("warn");
    expect(lifecycle("openai:made-up", "2026-12-26").state).toBe("unknown");
    expect(usable("openai:made-up", "2026-12-26")).toBe(false);
    expect(usable("openai:gpt-realtime-2.1-mini", "2027-06-01")).toBe(true);
  });
  it("finds hard-coded deprecated model ids in source files", () => {
    const hits = findDeprecatedReferences({ "a.ts": 'body: JSON.stringify({ model: "tts-1" })', "b.ts": "const m = 'gpt-realtime-2.1-mini'" }, "2026-12-26");
    expect(hits).toEqual([{ file: "a.ts", model: "tts-1", state: "warn", line: 1 }]);
  });
});

describe("exact-script verification", () => {
  it("ignores case and punctuation but not words", () => {
    expect(wordErrorRate("Guten Morgen! Wie war's in Graz?", "guten morgen wie wars in graz")).toBe(0);
    expect(wordErrorRate("Ich habe gekocht.", "Ich hab gekocht")).toBeCloseTo(1 / 3);
  });
  it("never approves without independent ASR and a named pronunciation reviewer", () => {
    const s = "Ich bin nach Wien geflogen.";
    expect(verifyEducationalTake(s, { providerTranscript: "Ich bin nach Wien gefahren.", asrTranscript: s, asrModel: "x" }, { reviewer: "R", verdict: "pass" })).toMatchObject({ ok: false, reason: "provider_transcript_mismatch" });
    expect(verifyEducationalTake(s, { providerTranscript: s, asrTranscript: null, asrModel: null }, { reviewer: "R", verdict: "pass" })).toMatchObject({ ok: false, reason: "asr_missing" });
    expect(verifyEducationalTake(s, { providerTranscript: null, asrTranscript: s, asrModel: "x" }, { reviewer: null, verdict: null })).toMatchObject({ ok: false, reason: "pronunciation_not_reviewed" });
    expect(verifyEducationalTake(s, { providerTranscript: null, asrTranscript: s, asrModel: "x" }, { reviewer: "R", verdict: "fail", notes: "Wien" })).toMatchObject({ ok: false, reason: "pronunciation_failed" });
    expect(verifyEducationalTake(s, { providerTranscript: s, asrTranscript: "Ich bin nach Wien geflogen", asrModel: "x" }, { reviewer: "R", verdict: "pass" })).toEqual({ ok: true });
  });
});

describe("Realtime adapter (no network)", () => {
  const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
  const events = [
    { type: "response.output_audio.delta", delta: b64([1, 0, 2, 0]) },
    { type: "response.output_audio_transcript.delta", delta: "Hallo " },
    { type: "response.output_audio.delta", delta: b64([3, 0]) },
    { type: "response.output_audio_transcript.done", transcript: "Hallo Laura." },
    { type: "response.done" },
  ];
  it("builds a verbatim-reading session and assembles audio and transcript", () => {
    const ev = buildRealtimeEvents("Hallo Laura.", "marin", { slow: true });
    expect(ev.map((e) => e.type)).toEqual(["session.update", "conversation.item.create", "response.create"]);
    expect(JSON.stringify(ev[0])).toMatch(/word for word.*slowly/);
    const r = assembleRealtime(events);
    expect([...r.pcm]).toEqual([1, 0, 2, 0, 3, 0]);
    expect(r.transcript).toBe("Hallo Laura.");
    const wav = pcm16ToWav(r.pcm);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(wav.length).toBe(44 + 6);
  });
  it("runs against a fake socket and reports provider errors and early closes", async () => {
    const fake = (evs: object[], closeEarly = false): (() => SocketLike) => () => {
      const s: SocketLike = { send: () => {}, close: () => {}, onmessage: null, onerror: null, onclose: null, onopen: null };
      setTimeout(() => { s.onopen?.({}); for (const e of evs) s.onmessage?.({ data: JSON.stringify(e) }); if (closeEarly) s.onclose?.({}); }, 0);
      return s;
    };
    expect((await runRealtime(fake(events), "Hallo Laura.", "marin")).error).toBeNull();
    expect((await runRealtime(fake([{ type: "error", error: { code: "rate_limit" } }]), "x", "marin")).error).toMatch(/rate_limit/);
    expect((await runRealtime(fake([], true), "x", "marin")).error).toBe("closed_early");
  });
});

describe("use-case routing", () => {
  const all = [{ model: "elevenlabs:eleven_multilingual_v2", enabled: true }, { model: "openai:gpt-realtime-2.1-mini", enabled: true }, { model: "openai:tts-1", enabled: true }];
  it("keeps educational audio out of on-demand generation", () => {
    expect(planSpeech("educational", all, "2026-12-26", true).kind).toBe("serve_stored");
  });
  it("drops the retired model after shutdown and degrades to the device voice when nothing is left", () => {
    const p = planSpeech("narration", all, "2027-01-07", true);
    expect(p).toMatchObject({ kind: "generate", attempts: ["elevenlabs:eleven_multilingual_v2", "openai:gpt-realtime-2.1-mini"] });
    expect(planSpeech("narration", [{ model: "openai:tts-1", enabled: true }], "2027-01-07", true)).toMatchObject({ kind: "degrade", to: "browser" });
    expect(planSpeech("narration", all, "2026-12-26", false)).toMatchObject({ kind: "degrade", reason: "budget" });
    expect(planSpeech("tutoring", [], "2026-12-26", true)).toMatchObject({ kind: "degrade", to: "text_only" });
  });
  it("caches by everything that changes the audio, and retries only transient errors", async () => {
    const a = await cacheKey({ model: "m", voice: "v", speed: 1, lang: "de", text: "Hallo" });
    expect(a).not.toBe(await cacheKey({ model: "m", voice: "v", speed: 0.8, lang: "de", text: "Hallo" }));
    expect(isTransient(503)).toBe(true);
    expect(isTransient(429, "insufficient_quota")).toBe(false);
    expect(isTransient(400)).toBe(false);
  });
});

describe("narration migration", () => {
  const ok = (body = "MP3") => Promise.resolve(new Response(body, { status: 200 }));
  it("is off by default: with no flags only the legacy model is tried, and after shutdown it degrades", async () => {
    const calls: string[] = [];
    const f = ((u: string) => { calls.push(String(u)); return ok(); }) as unknown as typeof fetch;
    const r1 = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2026-12-26" }, { OPENAI_API_KEY: "k" }, { fetch: f });
    expect(r1).toMatchObject({ ok: true, provider: "openai-tts-legacy" });
    const r2 = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-06" }, { OPENAI_API_KEY: "k" }, { fetch: f });
    expect(r2).toMatchObject({ ok: false, fallback: "browser", reason: "no_usable_provider" });
    expect(calls.length).toBe(1);
  });
  it("falls through ElevenLabs failure to the next provider, and to the device voice when all fail", async () => {
    const seq = [new Response("x", { status: 503 }), new Response("MP3", { status: 200 })];
    const f = (() => Promise.resolve(seq.shift()!)) as unknown as typeof fetch;
    const env = { OPENAI_API_KEY: "k", ELEVENLABS_API_KEY: "e", ELEVENLABS_NARRATION_VOICE: "v1", SPEECH_ENABLE_ELEVENLABS: "enabled" };
    expect(await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2026-12-26" }, env, { fetch: f })).toMatchObject({ ok: true, provider: "openai-tts-legacy" });
    const bad = (() => Promise.resolve(new Response("x", { status: 500 }))) as unknown as typeof fetch;
    expect(await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2026-12-26" }, env, { fetch: bad })).toMatchObject({ ok: false, reason: "all_providers_failed" });
  });
});

describe("educational module hardening", () => {
  const base = { bookId: "cgm-a1", trackId: "13.01", script: "| **Laura:** Hallo!", lang: "de-DE", modelKey: "elevenlabs:eleven_v3", voices: { Laura: { provider: "elevenlabs", voiceId: "v-laura" } } };
  it("validates every field before anything else happens", () => {
    expect(code(() => validateRequest(base))).toBe("none");
    expect(code(() => validateRequest({ ...base, trackId: "../13.01" }))).toBe("bad_id");
    expect(code(() => validateRequest({ ...base, voices: { Laura: { provider: "elevenlabs", voiceId: "v/../../x" } } }))).toBe("bad_voice");
    expect(code(() => validateRequest({ ...base, script: "x".repeat(20001) }))).toBe("bad_script");
    expect(code(() => validateRequest({ ...base, modelKey: "openai:tts-9" }))).toBe("unknown_model");
  });
  it("gives the same idempotency key for a retry and a new key for a changed script or voice", async () => {
    const v = { Laura: { provider: "elevenlabs" as const, voiceId: "v-laura" } };
    const k1 = await idempotencyKey({ bookId: "b", trackId: "13.01", speed: "normal", textSha256: "a".repeat(64), modelKey: "m", voices: v });
    expect(k1).toBe(await idempotencyKey({ bookId: "b", trackId: "13.01", speed: "normal", textSha256: "a".repeat(64), modelKey: "m", voices: v }));
    expect(k1).not.toBe(await idempotencyKey({ bookId: "b", trackId: "13.01", speed: "slow", textSha256: "a".repeat(64), modelKey: "m", voices: v }));
  });
  it("refuses to send a Realtime model to the speech endpoint", () => {
    const segs = parseDialogue("| **Laura:** Hallo!", "de-DE");
    expect(code(() => buildRequests(segs, { Laura: { provider: "openai", voiceId: "marin" } }, "openai:gpt-realtime-2.1-mini", "normal", [], "2026-12-26"))).toBe("use_realtime");
  });
});
