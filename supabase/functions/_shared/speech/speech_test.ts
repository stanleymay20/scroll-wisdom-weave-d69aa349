// Deno tests for the v0.7 speech layer. Run: deno test --allow-net=127.0.0.1 supabase/functions/_shared/speech/
// Provider calls are FAKES (fetch stubs, a local WebSocket server). Nothing here contacts OpenAI or ElevenLabs.
import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { firstUsable, lifecycle, usable, findModel } from "./registry.ts";
import { planSpeech } from "./router.ts";
import { assembleRealtime, mintClientSecret, realtimeProtocols, runRealtime, socketFactory, type SocketLike, RealtimeAuthError } from "./realtime.ts";
import { concatMp3, concatWav, sniff, validateAudio, mp3Frames } from "./audio.ts";
import { alignWords, assessEvidence, discrepanciesFor, type VerificationEvidence } from "./verify.ts";
import { assertCacheable, cachedNarration, narrationCacheKey, purgeNarrationCache, type CacheEntry, type CacheStore } from "./cache.ts";
import { synthesizeNarration, type SpendController } from "./narration.ts";
import { transcriptionModel } from "./transcription.ts";
import { pcm16ToWav } from "./realtime.ts";

// ---------- helpers
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const pcm = (n: number) => new Uint8Array(n).map((_, i) => i % 256);
function mp3(frames = 4, id3 = false): Uint8Array { // MPEG-1 Layer III, 128 kbps, 44.1 kHz: 417-byte frames
  const f = new Uint8Array(417); f[0] = 0xff; f[1] = 0xfb; f[2] = 0x90; f[3] = 0x00;
  const tag = id3 ? new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10, ...new Array(10).fill(0)]) : new Uint8Array(0);
  const out = new Uint8Array(tag.length + frames * 417); out.set(tag); for (let i = 0; i < frames; i++) out.set(f, tag.length + i * 417); return out;
}
const ok = (id = "resp_1", audio = pcm(4800), transcript = "Guten Tag.") => [
  { type: "session.updated" },
  { type: "response.created", response: { id, status: "in_progress" } },
  { type: "response.output_audio.delta", response_id: id, delta: b64(audio.subarray(0, 2400)) },
  { type: "response.output_audio_transcript.delta", response_id: id, delta: transcript },
  { type: "response.output_audio.delta", response_id: id, delta: b64(audio.subarray(2400)) },
  { type: "response.output_audio.done", response_id: id },
  { type: "response.output_audio_transcript.done", response_id: id, transcript },
  { type: "response.done", response: { id, status: "completed" } },
];

// ---------- registry, lifecycle, transcription
Deno.test("registry: retired models blocked from their shutdown date; unknown fails closed; snapshots inherit", () => {
  assertEquals(lifecycle("openai:tts-1", "2027-01-05").state, "warn");
  assertEquals(lifecycle("openai:tts-1", "2027-01-06").state, "blocked");
  assertEquals(lifecycle("openai:gpt-4o-mini-tts-2025-12-15", "2027-01-06").state, "blocked");
  assertEquals(lifecycle("openai:made-up", "2026-12-26").state, "unknown");
  assertEquals(lifecycle("openai:tts-1", "not-a-date").state, "unknown");
  assert(usable("openai:gpt-realtime-2.1-mini", "2027-06-01"));
  assertEquals(findModel("openai:gpt-realtime")?.shutdown, "2027-01-20");
  assertEquals(firstUsable(["openai:tts-1", "elevenlabs:eleven_v3"], "2027-01-07"), "elevenlabs:eleven_v3");
});
Deno.test("transcription: whisper-1 until shutdown, gpt-transcribe after (or when preferred)", () => {
  assertEquals(transcriptionModel("2027-01-10"), "whisper-1");
  assertEquals(transcriptionModel("2027-02-26"), "gpt-transcribe");
  assertEquals(transcriptionModel("2027-01-10", "gpt-transcribe"), "gpt-transcribe");
});
Deno.test("router: educational audio is never generated on demand; retired models skipped", () => {
  assertEquals(planSpeech("educational", [], "2026-12-26").kind, "serve_stored");
  assertEquals(planSpeech("narration", [{ model: "openai:tts-1", enabled: true }], "2027-01-06").kind, "degrade");
});

// ---------- Realtime authentication
Deno.test("realtime auth: client secret minted with the Authorization header; only ek_ secrets go into the subprotocol", async () => {
  let seen: { url: string; auth: string | null; body: Record<string, unknown> } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    seen = { url, auth: new Headers(init.headers).get("Authorization"), body: JSON.parse(String(init.body)) };
    return new Response(JSON.stringify({ value: "ek_test123", expires_at: 1767000000 }), { status: 200 });
  }) as unknown as typeof fetch;
  const s = await mintClientSecret(fake, "sk-proj-SECRET", "coral", { ttlSeconds: 60 });
  assertEquals(s.value, "ek_test123");
  assertEquals(seen!.auth, "Bearer sk-proj-SECRET");
  assertEquals((seen!.body.expires_after as { seconds: number }).seconds, 60);
  assertEquals(realtimeProtocols(s.value), ["realtime", "openai-insecure-api-key.ek_test123"]);
  let threw = false; try { realtimeProtocols("sk-proj-SECRET"); } catch (e) { threw = (e as RealtimeAuthError).code === "not_ephemeral"; }
  assert(threw, "a long-lived key must never be sent as a subprotocol");
});
Deno.test("realtime auth: missing credentials, refusal, malformed secret, timeout", async () => {
  await assertRejects(() => mintClientSecret(fetch, undefined, "coral"), RealtimeAuthError, "not configured");
  const refuse = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
  await assertRejects(() => mintClientSecret(refuse, "k", "coral"), RealtimeAuthError, "refused");
  const bad = (async () => new Response(JSON.stringify({ value: "sk-wrong" }), { status: 200 })) as unknown as typeof fetch;
  await assertRejects(() => mintClientSecret(bad, "k", "coral"), RealtimeAuthError, "unexpected shape");
  const hang = ((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))))) as unknown as typeof fetch;
  await assertRejects(() => mintClientSecret(hang, "k", "coral", { timeoutMs: 50 }), RealtimeAuthError, "could not mint");
});
Deno.test("realtime auth: the real Deno WebSocket sends the subprotocols; a local server verifies them and streams a response", async () => {
  let protoHeader = "";
  const ac = new AbortController();
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen() {} }, (req) => {
    protoHeader = req.headers.get("sec-websocket-protocol") ?? "";
    const offered = protoHeader.split(",").map((s) => s.trim());
    if (!offered.includes("realtime") || !offered.some((p) => /^openai-insecure-api-key\.ek_/.test(p)) || req.headers.get("authorization")) return new Response("unauthorized", { status: 401 });
    const { socket, response } = Deno.upgradeWebSocket(req, { protocol: "realtime" });
    let n = 0;
    socket.onmessage = () => { if (++n === 3) for (const e of ok()) socket.send(JSON.stringify(e)); };
    return response;
  });
  const port = (server.addr as Deno.NetAddr).port;
  class LocalWS extends WebSocket { constructor(_u: string, p: string[]) { super(`ws://127.0.0.1:${port}/v1/realtime`, p); } }
  const r = await runRealtime(socketFactory("ek_local", LocalWS as unknown as new (u: string, p: string[]) => SocketLike), "Guten Tag.", "coral", { timeoutMs: 5000 });
  ac.abort(); await server.finished;
  assertEquals(r.status, "completed");
  assertEquals(r.pcm.length, 4800);
  assert(protoHeader.includes("openai-insecure-api-key.ek_local"));
});

// ---------- Realtime validation (incomplete, cancelled, failed, malformed, bounded)
Deno.test("realtime: a complete response is accepted and assembled in order", () => {
  const r = assembleRealtime(ok());
  assertEquals([r.status, r.pcm.length, r.transcript, r.responseId], ["completed", 4800, "Guten Tag.", "resp_1"]);
});
Deno.test("realtime: cancelled, failed, incomplete and in-progress responses are rejected", () => {
  for (const s of ["cancelled", "failed", "incomplete", "in_progress"]) {
    const ev = ok(); ev[ev.length - 1] = { type: "response.done", response: { id: "resp_1", status: s } };
    const r = assembleRealtime(ev);
    assertEquals([r.status, r.reason, r.pcm.length], ["rejected", `response_${s}`, 0]);
  }
});
Deno.test("realtime: malformed and out-of-order streams are rejected", () => {
  const cases: Array<[string, (e: Record<string, unknown>[]) => Record<string, unknown>[]]> = [
    ["foreign_response_id", (e) => (e[2] = { ...e[2], response_id: "resp_X" }, e)],
    ["delta_before_response_created", (e) => [e[0], e[2], ...e.slice(1)]],
    ["bad_base64", (e) => (e[2] = { ...e[2], delta: "!!!" }, e)],
    ["second_response", (e) => [...e.slice(0, 3), { type: "response.created", response: { id: "resp_2" } }, ...e.slice(3)]],
    ["transcript_not_done", (e) => e.filter((x) => x.type !== "response.output_audio_transcript.done")],
    ["audio_not_done", (e) => e.filter((x) => x.type !== "response.output_audio.done")],
    ["server_error:rate_limit_exceeded", (e) => [...e.slice(0, 3), { type: "error", error: { code: "rate_limit_exceeded" } }]],
    ["no_response_done", (e) => e.filter((x) => x.type !== "response.done")],
    ["transcript_inconsistent", (e) => (e[6] = { ...e[6], transcript: "Guten Abend." }, e)],
    ["malformed_event", (e) => [...e.slice(0, 2), {}, ...e.slice(2)]],
  ];
  for (const [reason, f] of cases) assertEquals(assembleRealtime(f(ok() as Record<string, unknown>[])).reason, reason, reason);
  const odd = assembleRealtime(ok("resp_1", pcm(4801)));
  assertEquals(odd.reason, "odd_pcm16_length");
  const empty = assembleRealtime(ok("resp_1", new Uint8Array(0)));
  assertEquals(empty.reason, "empty_audio");
});
Deno.test("realtime: memory is bounded (audio cap, event cap)", () => {
  assertEquals(assembleRealtime(ok("resp_1", pcm(4800)), { maxAudioBytes: 4000, maxEvents: 100 }).reason, "audio_too_large");
  assertEquals(assembleRealtime(ok(), { maxAudioBytes: 1e6, maxEvents: 3 }).reason, "too_many_events");
});
function fakeSocket(script: (ws: SocketLike & { emit: (e: unknown) => void; sent: string[] }) => void) {
  return () => {
    const sent: string[] = [];
    const ws = { sent, onmessage: null, onerror: null, onclose: null, onopen: null } as unknown as SocketLike & { emit: (e: unknown) => void; sent: string[] };
    ws.send = (d: string) => { sent.push(d); };
    ws.close = () => {};
    ws.emit = (e: unknown) => { ws.onmessage?.({ data: JSON.stringify(e) }); };
    setTimeout(() => { ws.onopen?.({}); script(ws); }, 0);
    return ws;
  };
}
Deno.test("realtime: timeout, early close, abort and server error end with a rejection (never a hang)", async () => {
  const t = await runRealtime(fakeSocket(() => {}), "x", "coral", { timeoutMs: 30 });
  assertEquals(t.reason, "timeout");
  const c = await runRealtime(fakeSocket((ws) => { ws.emit(ok()[1]); ws.onclose?.({}); }), "x", "coral", { timeoutMs: 1000 });
  assertEquals([c.reason, c.responseId], ["closed_early", "resp_1"]); // created => billing uncertain for the caller
  const ac = new AbortController();
  let sent: string[] = [];
  const p = runRealtime(fakeSocket((ws) => { sent = ws.sent; ws.emit(ok()[1]); }), "x", "coral", { timeoutMs: 1000, signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  const a = await p;
  assertEquals(a.reason, "aborted");
  assert(sent.some((s) => JSON.parse(s).type === "response.cancel"), "abort sends response.cancel");
});

// ---------- audio integrity and multi-segment assembly
Deno.test("audio: content type and magic bytes must agree; truncation detected", () => {
  validateAudio(mp3(4), "audio/mpeg", "mp3");
  for (const [b, ct, code] of [[mp3(4), "application/json", "content_type"], [new TextEncoder().encode('{"error":"quota"}'.padEnd(80, " ")), "audio/mpeg", "magic"], [mp3(4).subarray(0, 1000), "audio/mpeg", "truncated"]] as const) {
    let c = ""; try { validateAudio(b as Uint8Array, ct, "mp3"); } catch (e) { c = (e as { code: string }).code; }
    assertEquals(c, code);
  }
  validateAudio(pcm16ToWav(pcm(4800)), "audio/wav", "wav");
});
Deno.test("audio: segments joined without repeated ID3 headers; WAV segments merged into one header", () => {
  const j = concatMp3([mp3(3, true), mp3(2, true), mp3(2, true)]);
  assertEquals(sniff(j), "mp3");
  const f = mp3Frames(j);
  assertEquals([f.frames, f.clean], [7, true]);
  const w = concatWav([pcm16ToWav(pcm(100)), pcm16ToWav(pcm(200))]);
  assertEquals(new DataView(w.buffer).getUint32(40, true), 300);
  let thrown = ""; try { concatWav([pcm16ToWav(pcm(10), 24000), pcm16ToWav(pcm(10), 16000)]); } catch (e) { thrown = (e as { code: string }).code; }
  assertEquals(thrown, "format_mismatch");
});

// ---------- verification evidence (mirrors the database rule)
const REV = "4f1c2a3b-1d2e-4f5a-8b6c-7d8e9f0a1b2c", APP = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
function evidence(script: string, asr: string, provider: string | null = null): VerificationEvidence {
  return { bookId: "cgm-a1", trackId: "13.01", speed: "normal", version: 1, textSha256: "a".repeat(64), audioSha256: "b".repeat(64), providerTranscript: provider, asrTranscript: asr, asrModel: "whisper-small", discrepancies: discrepanciesFor(script, provider, asr), adjudications: [], pronunciation: { reviewerId: REV, verdict: "pass", notes: "" } };
}
const track = { bookId: "cgm-a1", trackId: "13.01", speed: "normal", version: 1, textSha256: "a".repeat(64), audioSha256: "b".repeat(64) };
Deno.test("verify: word alignment reports substitutions, insertions and deletions", () => {
  const d = alignWords("Ich bin gestern gefahren", "Ich bin gestern nicht gefahren heute", "asr");
  assertEquals(d.map((x) => x.kind), ["insertion", "insertion"]);
  assertEquals(alignWords("Grüß Gott", "Gruß Gott", "asr")[0], { index: 0, source: "asr", kind: "substitution", at: 0, expected: "grüß", heard: "gruß" });
});
Deno.test("verify: every discrepancy needs a human adjudication; genuine errors and provider mismatches block", () => {
  const s = "Grüß Gott, ich heiße Lukas.";
  const e = evidence(s, "Gruß Gott ich heiße Lukas");
  assertEquals(assessEvidence(e, track, s, APP), { ok: false, reasons: ["not_adjudicated:0"] });
  e.adjudications.push({ discrepancyIndex: 0, decision: "recogniser_error", reviewerId: REV, note: "ü audible" });
  assertEquals(assessEvidence(e, track, s, APP), { ok: true });
  e.adjudications[0] = { ...e.adjudications[0], decision: "genuine_error" };
  assert(!assessEvidence(e, track, s, APP).ok);
  const p = evidence(s, s, "Grüß Gott, ich heiße Lukas. Wie geht es dir?");
  const r = assessEvidence(p, track, s, APP);
  assert(!r.ok && r.reasons.some((x) => x.startsWith("provider_said_something_else")));
});
Deno.test("verify: stale or mismatched evidence and unauthenticated reviewers are refused", () => {
  const s = "Hallo.";
  const e = evidence(s, "Hallo.");
  assert(!assessEvidence({ ...e, audioSha256: "c".repeat(64) }, track, s, APP).ok);
  assert(!assessEvidence({ ...e, version: 2 }, track, s, APP).ok);
  assert(!assessEvidence(e, track, "Hallo, Anna.", APP).ok, "script changed after the evidence was made");
  assert(!assessEvidence({ ...e, pronunciation: { reviewerId: "Stanley", verdict: "pass", notes: "" } }, track, s, APP).ok);
  assert(!assessEvidence(e, track, s, "Stanley").ok);
});

// ---------- cache privacy
Deno.test("cache: only narration, only book-scoped; scope is part of the key; hit returns a signed URL", async () => {
  let c = ""; try { assertCacheable("tutoring", "book:0f0f0f0f-0000-4000-8000-000000000000", "x"); } catch (e) { c = (e as { code: string }).code; } assertEquals(c, "not_cacheable");
  try { assertCacheable("narration", "user:abc", "x"); } catch (e) { c = (e as { code: string }).code; } assertEquals(c, "bad_scope");
  const A = "book:0f0f0f0f-0000-4000-8000-000000000001" as const, B = "book:0f0f0f0f-0000-4000-8000-000000000002" as const;
  const base = { provider: "elevenlabs", model: "m", voice: "v", speed: 1, lang: "de", text: "Hallo" };
  assert(await narrationCacheKey({ ...base, scope: A }) !== await narrationCacheKey({ ...base, scope: B }));
  const rows = new Map<string, CacheEntry>(); let gen = 0;
  const store: CacheStore = { find: async (k, s) => { const r = rows.get(k); return r && r.scope === s ? r : null; }, put: async (e) => { rows.set(e.key, e); }, signedUrl: async (p, ttl) => `signed://${p}?ttl=${ttl}` };
  const g = async () => (gen++, { audio: mp3(3), contentType: "audio/mpeg", audioSha256: "d".repeat(64) });
  const now = "2026-12-27T10:00:00.000Z";
  const r1 = await cachedNarration(store, { useCase: "narration", scope: A, ...base, now }, g);
  const r2 = await cachedNarration(store, { useCase: "narration", scope: A, ...base, now }, g);
  const r3 = await cachedNarration(store, { useCase: "narration", scope: B, ...base, now }, g);
  assertEquals([r1.hit, r2.hit, r3.hit, gen], [false, true, false, 2]);
  assert(r2.url.includes("ttl=300"));
});

// ---------- narration: credentials, spend limits, uncertain billing, fallback
const fakeSpend = () => { const log: string[] = []; const s: SpendController = { reserve: async (r) => (log.push(`reserve ${r.provider}`), { ok: true, id: "r1", replay: false }), settle: async (_id, o) => { log.push(`settle ${o}`); } }; return { s, log }; };
Deno.test("narration: missing provider credentials degrade to the device voice without any call", async () => {
  let calls = 0;
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-07" }, {}, { fetch: (async () => (calls++, new Response())) as unknown as typeof fetch });
  assertEquals([r.ok, calls], [false, 0]);
  if (!r.ok) assertEquals(r.fallback, "browser");
});
Deno.test("narration: without a spend controller, paid providers are skipped (fail closed)", async () => {
  let calls = 0;
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-07" }, { ELEVENLABS_API_KEY: "k", ELEVENLABS_NARRATION_VOICE: "v", SPEECH_ENABLE_ELEVENLABS: "enabled" }, { fetch: (async () => (calls++, new Response())) as unknown as typeof fetch });
  assertEquals([r.ok, calls], [false, 0]);
});
Deno.test("narration: budget exhaustion (limit reached) skips the provider and degrades", async () => {
  const s: SpendController = { reserve: async () => ({ ok: false, reason: "limit_reached" }), settle: async () => {} };
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-07" }, { ELEVENLABS_API_KEY: "k", ELEVENLABS_NARRATION_VOICE: "v", SPEECH_ENABLE_ELEVENLABS: "enabled" }, { fetch: (async () => new Response(mp3(4), { headers: { "content-type": "audio/mpeg" } })) as unknown as typeof fetch, spend: s });
  assert(!r.ok && r.warnings.some((w) => w.includes("limit_reached")));
});
Deno.test("narration: provider timeout after the request was sent is settled as UNCERTAIN, then falls back", async () => {
  const { s, log } = fakeSpend();
  const hang = ((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("t", "AbortError"))))) as unknown as typeof fetch;
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-07" }, { ELEVENLABS_API_KEY: "k", ELEVENLABS_NARRATION_VOICE: "v", SPEECH_ENABLE_ELEVENLABS: "enabled" }, { fetch: hang, spend: s, timeoutMs: 30 });
  assertEquals(r.ok, false);
  assertEquals(log, ["reserve elevenlabs", "settle uncertain"]);
});
Deno.test("narration: a JSON error body served as audio is rejected (integrity), counted as consumed", async () => {
  const { s, log } = fakeSpend();
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-07" }, { ELEVENLABS_API_KEY: "k", ELEVENLABS_NARRATION_VOICE: "v", SPEECH_ENABLE_ELEVENLABS: "enabled" }, { fetch: (async () => new Response('{"detail":"x"}'.padEnd(80), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch, spend: s });
  assert(!r.ok && r.warnings.some((w) => w.includes("bad audio")));
  assertEquals(log, ["reserve elevenlabs", "settle consumed"]);
});
Deno.test("narration: retired legacy model is never called after its shutdown (retired-model behaviour)", async () => {
  let calls = 0;
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-06" }, { OPENAI_API_KEY: "k" }, { fetch: (async () => (calls++, new Response(mp3(4), { headers: { "content-type": "audio/mpeg" } }))) as unknown as typeof fetch });
  assertEquals([r.ok, calls], [false, 0]);
  const before = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-05" }, { OPENAI_API_KEY: "k" }, { fetch: (async () => (calls++, new Response(mp3(4), { headers: { "content-type": "audio/mpeg" } }))) as unknown as typeof fetch });
  assertEquals([before.ok, calls], [true, 1]);
});
Deno.test("narration: Realtime incomplete response is not served; created response settled as uncertain", async () => {
  const { s, log } = fakeSpend();
  const connect = async () => fakeSocket((ws) => { const e = ok(); e[e.length - 1] = { type: "response.done", response: { id: "resp_1", status: "incomplete" } }; for (const x of e) ws.emit(x); });
  const r = await synthesizeNarration({ text: "Hallo", voice: "nova", today: "2027-01-07" }, { OPENAI_API_KEY: "k", SPEECH_ENABLE_REALTIME: "enabled", SPEECH_ENABLE_LEGACY_OPENAI: "disabled" }, { fetch, connectRealtime: connect, spend: s });
  assert(!r.ok && r.warnings.some((w) => w.includes("response_incomplete")));
  assertEquals(log, ["reserve openai", "settle uncertain"]);
});
Deno.test("narration: Realtime complete response is served as WAV with its transcript", async () => {
  const { s } = fakeSpend();
  const r = await synthesizeNarration({ text: "Guten Tag.", voice: "nova", today: "2027-01-07" }, { OPENAI_API_KEY: "k", SPEECH_ENABLE_REALTIME: "enabled" }, { fetch, connectRealtime: async () => fakeSocket((ws) => { for (const x of ok()) ws.emit(x); }), spend: s });
  assert(r.ok);
  if (r.ok) assertEquals([r.contentType, r.transcript, sniff(r.audio)], ["audio/wav", "Guten Tag.", "wav"]);
});

Deno.test("cache purge: objects removed before rows; scope validated; batches until empty", async () => {
  const log: string[] = [];
  let rows = Array.from({ length: 3 }, (_, i) => ({ cache_key: "k" + i, storage_path: "p" + i }));
  const q: Record<string, unknown> = {};
  Object.assign(q, { select: () => q, limit: () => q, eq: () => q, lt: () => q, then: (ok: (v: unknown) => void) => ok({ data: rows.slice(0, 2), error: null }) });
  const sb = {
    from: () => ({ ...q, delete: () => ({ in: (_c: string, keys: string[]) => { log.push("rows:" + keys.join()); rows = rows.filter((r) => !keys.includes(r.cache_key)); return { error: null }; } }) }),
    storage: { from: () => ({ remove: (paths: string[]) => { log.push("objects:" + paths.join()); return { error: null }; } }) },
  };
  const r = await purgeNarrationCache(sb as unknown as Parameters<typeof purgeNarrationCache>[0], { now: "2027-01-01T00:00:00Z", batch: 2 });
  assertEquals(r.removed, 3);
  assertEquals(log, ["objects:p0,p1", "rows:k0,k1", "objects:p2", "rows:k2"]);
  await assertRejects(() => purgeNarrationCache(sb as unknown as Parameters<typeof purgeNarrationCache>[0], { scope: "user:x" as never, now: "x" }));
});

// v0.8: retirements re-checked on 26 Dec 2026 against the OpenAI deprecations page.
Deno.test("v0.8 registry: Realtime mini and 4o-realtime retire on 20 Jan 2027; snapshots follow their base", () => {
  for (const id of ["openai:gpt-realtime-mini", "openai:gpt-realtime-mini-2025-12-15", "openai:gpt-4o-realtime", "openai:gpt-realtime-2025-08-28"]) {
    assertEquals(usable(id, "2027-01-19"), true, id);
    assertEquals(usable(id, "2027-01-20"), false, id);
  }
  assertEquals(usable("openai:gpt-realtime-2.1", "2027-03-01"), true);
});
Deno.test("v0.8 registry: the 2025-03-20 mini-transcribe snapshot retires before its base model", () => {
  assertEquals(usable("openai:gpt-4o-mini-transcribe-2025-03-20", "2027-01-20"), false);
  assertEquals(usable("openai:gpt-4o-mini-transcribe", "2027-01-20"), true);
  assertEquals(usable("openai:gpt-4o-mini-transcribe-2025-12-15", "2027-02-26"), false);
});
