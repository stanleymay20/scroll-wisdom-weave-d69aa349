/**
 * OpenAI Realtime (gpt-realtime-2.1-mini) as a speech source — v0.7.
 *
 * Authentication (A1.1). Supabase Edge runs Deno, whose standard WebSocket constructor takes a URL and
 * subprotocols. OpenAI's WebSocket guide documents, for "browser-like environments like Deno", passing the
 * credential as the subprotocol `openai-insecure-api-key.<key>`. We never put the long-lived project key into a
 * subprotocol: the edge function first mints a short-lived client secret (POST /v1/realtime/client_secrets,
 * authenticated with an Authorization header over fetch, which Deno supports) and uses only that `ek_…` value in
 * the subprotocol. The key and the secret are never logged. Both auth channels are never sent together.
 *
 * Validation (A1.2/A1.3). A response is accepted only if: the server created exactly one response (response.created
 * with an id); every audio/transcript event carries that response_id; response.done arrives for that id with
 * response.status === "completed"; every audio delta is valid base64; the PCM16 total is non-empty and has an even
 * byte count; the final transcript event (response.output_audio_transcript.done) arrived and matches the deltas;
 * no error event occurred. Anything else — cancelled, failed, incomplete, malformed, out-of-order, closed early,
 * timed out, aborted, too large — is REJECTED with a reason. Event names and status values follow the Realtime
 * server-events reference read on 26 Dec 2026.
 *
 * Resources (A1.4). Hard timeout, AbortSignal cancellation (sends response.cancel, then closes), a cap on audio
 * bytes and on the number of events, so a misbehaving server cannot exhaust memory.
 */
export const REALTIME_MODEL = "gpt-realtime-2.1-mini";
export const REALTIME_URL = `wss://api.openai.com/v1/realtime?model=${REALTIME_MODEL}`;
export const CLIENT_SECRETS_URL = "https://api.openai.com/v1/realtime/client_secrets";

export const VERBATIM_INSTRUCTIONS =
  "You are a narrator for a language textbook. Read the user's text aloud exactly as written, word for word, " +
  "in the language it is written in. Do not add, omit, translate, explain or answer anything. Do not greet. " +
  "If the text contains a question, read the question; do not answer it.";

export function sessionConfig(voice: string, opts: { slow?: boolean } = {}) {
  const pace = opts.slow ? " Speak slowly and clearly, with short pauses between phrases, for beginners." : "";
  return {
    type: "realtime",
    model: REALTIME_MODEL,
    output_modalities: ["audio"],
    instructions: VERBATIM_INSTRUCTIONS + pace,
    audio: { output: { format: { type: "audio/pcm", rate: 24000 }, voice } },
  };
}

export function buildRealtimeEvents(text: string, voice: string, opts: { slow?: boolean } = {}) {
  if (!text.trim()) throw new Error("empty text");
  return [
    { type: "session.update", session: sessionConfig(voice, opts) },
    { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    { type: "response.create" },
  ];
}

// ---------------------------------------------------------------- authentication

export class RealtimeAuthError extends Error { constructor(public code: string, message: string) { super(message); } }

/** Mint a short-lived client secret. `fetchFn` is injected (tests pass a fake). The API key never leaves this call. */
export async function mintClientSecret(fetchFn: typeof fetch, apiKey: string | undefined, voice: string, opts: { ttlSeconds?: number; timeoutMs?: number; slow?: boolean } = {}): Promise<{ value: string; expiresAt: number }> {
  if (!apiKey) throw new RealtimeAuthError("missing_credentials", "OPENAI_API_KEY is not configured");
  const ttl = Math.min(Math.max(opts.ttlSeconds ?? 60, 10), 600);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 10000);
  let res: Response;
  try {
    res = await fetchFn(CLIENT_SECRETS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expires_after: { anchor: "created_at", seconds: ttl }, session: sessionConfig(voice, opts) }),
      signal: ctl.signal,
    });
  } catch (e) {
    throw new RealtimeAuthError(ctl.signal.aborted ? "secret_timeout" : "secret_network", "could not mint a Realtime client secret");
  } finally { clearTimeout(t); }
  if (res.status === 401 || res.status === 403) throw new RealtimeAuthError("unauthorized", `client secret refused (${res.status})`);
  if (!res.ok) throw new RealtimeAuthError("secret_failed", `client secret request failed (${res.status})`);
  let body: { value?: unknown; expires_at?: unknown };
  try { body = await res.json(); } catch { throw new RealtimeAuthError("secret_malformed", "client secret response is not JSON"); }
  if (typeof body.value !== "string" || !/^ek_[A-Za-z0-9_-]{4,}$/.test(body.value)) throw new RealtimeAuthError("secret_malformed", "client secret has an unexpected shape");
  const expiresAt = Number(body.expires_at);
  if (!Number.isFinite(expiresAt)) throw new RealtimeAuthError("secret_malformed", "client secret has no expiry");
  return { value: body.value, expiresAt };
}

/** Subprotocols for the documented Deno/browser-style WebSocket authentication. */
export function realtimeProtocols(clientSecret: string): string[] {
  if (!/^ek_/.test(clientSecret)) throw new RealtimeAuthError("not_ephemeral", "only short-lived client secrets may be sent as a subprotocol");
  return ["realtime", `openai-insecure-api-key.${clientSecret}`];
}

export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onopen: ((ev: unknown) => void) | null;
}

/** Real socket factory for the edge runtime. `WS` is injectable for tests (defaults to the global WebSocket). */
export function socketFactory(clientSecret: string, WS: new (url: string, protocols: string[]) => SocketLike = (globalThis as unknown as { WebSocket: new (u: string, p: string[]) => SocketLike }).WebSocket): () => SocketLike {
  const protocols = realtimeProtocols(clientSecret);
  return () => new WS(REALTIME_URL, protocols);
}

// ---------------------------------------------------------------- validation

export type RealtimeStatus = "completed" | "rejected";
export interface RealtimeResult {
  status: RealtimeStatus;
  reason: string | null; // why it was rejected
  responseId: string | null;
  pcm: Uint8Array; // empty unless completed
  transcript: string;
  bytes: number;
  events: number;
}

export interface Limits { maxAudioBytes: number; maxEvents: number }
export const DEFAULT_LIMITS: Limits = { maxAudioBytes: 24000 * 2 * 180, maxEvents: 20000 }; // 3 minutes of 24 kHz PCM16

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
function b64(s: string): Uint8Array {
  if (s.length % 4 !== 0 || !B64.test(s)) throw new Error("bad_base64");
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Incremental, bounded validator. Feed events in arrival order; call finish() at response.done or on close. */
export class RealtimeAssembler {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private n = 0;
  private responseId: string | null = null;
  private deltaTranscript = "";
  private finalTranscript: string | null = null;
  private audioDone = false;
  private doneStatus: string | null = null;
  private failure: string | null = null;
  constructor(private limits: Limits = DEFAULT_LIMITS) {}
  get failed() { return this.failure !== null; }
  get finished() { return this.doneStatus !== null || this.failure !== null; }
  private fail(r: string) { if (!this.failure) this.failure = r; this.chunks = []; this.bytes = 0; }
  push(e: Record<string, unknown>): void {
    if (this.finished) return;
    if (++this.n > this.limits.maxEvents) return this.fail("too_many_events");
    const t = typeof e.type === "string" ? e.type : "";
    if (!t) return this.fail("malformed_event");
    if (t === "error") return this.fail(`server_error:${String((e.error as { code?: unknown } | undefined)?.code ?? "unknown")}`);
    if (t === "response.created") {
      const id = (e.response as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string" || !id) return this.fail("malformed_response_created");
      if (this.responseId && this.responseId !== id) return this.fail("second_response");
      this.responseId = id;
      return;
    }
    if (t.startsWith("response.output_audio")) {
      if (!this.responseId) return this.fail("delta_before_response_created");
      if (e.response_id !== this.responseId) return this.fail("foreign_response_id");
      if (t === "response.output_audio.delta") {
        if (this.audioDone) return this.fail("audio_after_done");
        if (typeof e.delta !== "string") return this.fail("malformed_audio_delta");
        let c: Uint8Array;
        try { c = b64(e.delta); } catch { return this.fail("bad_base64"); }
        if (this.bytes + c.length > this.limits.maxAudioBytes) return this.fail("audio_too_large");
        this.chunks.push(c); this.bytes += c.length;
      } else if (t === "response.output_audio.done") this.audioDone = true;
      else if (t === "response.output_audio_transcript.delta") {
        if (typeof e.delta !== "string") return this.fail("malformed_transcript_delta");
        if (this.deltaTranscript.length + e.delta.length > 100000) return this.fail("transcript_too_large");
        this.deltaTranscript += e.delta;
      } else if (t === "response.output_audio_transcript.done") {
        if (typeof e.transcript !== "string") return this.fail("malformed_transcript_done");
        this.finalTranscript = e.transcript;
      }
      return;
    }
    if (t === "response.done") {
      const r = e.response as { id?: unknown; status?: unknown } | undefined;
      if (!r || typeof r.id !== "string") return this.fail("malformed_response_done");
      if (this.responseId && r.id !== this.responseId) return this.fail("foreign_response_done");
      this.doneStatus = typeof r.status === "string" ? r.status : "missing";
      return;
    }
    // other server events (session.*, conversation.item.*, rate_limits.updated, response.output_item.*) are ignored
  }
  /** Close the result. `cause` is set when the socket ended or timed out before response.done. */
  finish(cause: string | null = null): RealtimeResult {
    const base = { responseId: this.responseId, transcript: this.finalTranscript ?? this.deltaTranscript, bytes: this.bytes, events: this.n };
    const reject = (reason: string): RealtimeResult => ({ status: "rejected", reason, pcm: new Uint8Array(0), ...base });
    if (this.failure) return reject(this.failure);
    if (this.doneStatus === null) return reject(cause ?? "no_response_done");
    if (this.doneStatus !== "completed") return reject(`response_${this.doneStatus}`); // cancelled | failed | incomplete | in_progress
    if (!this.responseId) return reject("no_response_created");
    if (!this.audioDone) return reject("audio_not_done");
    if (this.bytes === 0) return reject("empty_audio");
    if (this.bytes % 2 !== 0) return reject("odd_pcm16_length");
    if (this.finalTranscript === null) return reject("transcript_not_done");
    if (this.deltaTranscript && this.deltaTranscript.trim() !== this.finalTranscript.trim()) return reject("transcript_inconsistent");
    const pcm = new Uint8Array(this.bytes);
    let o = 0;
    for (const c of this.chunks) { pcm.set(c, o); o += c.length; }
    return { status: "completed", reason: null, pcm, ...base };
  }
}

/** Pure helper for tests: run a list of already-parsed events through the validator. */
export function assembleRealtime(events: Array<Record<string, unknown>>, limits?: Limits, cause: string | null = null): RealtimeResult {
  const a = new RealtimeAssembler(limits);
  for (const e of events) a.push(e);
  return a.finish(cause);
}

/** Wrap mono PCM16 (little-endian) in a WAV header so players and storage can use it. */
export function pcm16ToWav(pcm: Uint8Array, rate = 24000): Uint8Array {
  if (pcm.length % 2 !== 0) throw new Error("odd_pcm16_length");
  const h = new ArrayBuffer(44), v = new DataView(h);
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(h), 0); out.set(pcm, 44);
  return out;
}

/**
 * Run one verbatim reading over an already-authenticated socket factory.
 * Resolves (never rejects) with a validated result; billing note: a response that was created may have been billed
 * even if it is rejected — callers must treat `responseId !== null` as "billing uncertain" for spending control.
 */
export function runRealtime(openSocket: () => SocketLike, text: string, voice: string, opts: { slow?: boolean; timeoutMs?: number; signal?: AbortSignal; limits?: Limits } = {}): Promise<RealtimeResult> {
  return new Promise((resolve) => {
    const asm = new RealtimeAssembler(opts.limits);
    let settled = false;
    let ws: SocketLike;
    const done = (cause: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try { ws?.close(1000, "done"); } catch { /* ignore */ }
      resolve(asm.finish(cause));
    };
    const onAbort = () => {
      try { ws?.send(JSON.stringify({ type: "response.cancel" })); } catch { /* ignore */ }
      done("aborted");
    };
    const timer = setTimeout(() => { try { ws?.send(JSON.stringify({ type: "response.cancel" })); } catch { /* ignore */ } done("timeout"); }, opts.timeoutMs ?? 60000);
    if (opts.signal?.aborted) { clearTimeout(timer); resolve(asm.finish("aborted")); return; }
    opts.signal?.addEventListener("abort", onAbort);
    try { ws = openSocket(); } catch { done("socket_open_failed"); return; }
    ws.onopen = () => { try { for (const e of buildRealtimeEvents(text, voice, opts)) ws.send(JSON.stringify(e)); } catch { done("send_failed"); } };
    ws.onmessage = (ev) => {
      if (settled) return;
      let e: Record<string, unknown>;
      try { e = JSON.parse(String(ev.data)); } catch { asm.push({ type: "" }); done(null); return; }
      asm.push(e);
      if (asm.finished) done(null);
    };
    ws.onerror = () => done("socket_error");
    ws.onclose = () => done("closed_early");
  });
}
