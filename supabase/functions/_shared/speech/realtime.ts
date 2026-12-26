/**
 * OpenAI Realtime (gpt-realtime-2.1-mini) as a speech source.
 * The Realtime model is a conversational model, not a text-to-speech engine: it can paraphrase.
 * Every use therefore returns the model's own transcript, and fixed educational recordings must
 * pass verifyEducationalTake() before anyone can approve them.
 * Event names follow the Realtime API reference read on 26 Dec 2026 (session.update,
 * conversation.item.create, response.create, response.output_audio.delta, response.done;
 * audio defaults to PCM16 24 kHz mono). Transcript event names must be confirmed in staging.
 */
export const REALTIME_URL = "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini";

export const VERBATIM_INSTRUCTIONS =
  "You are a narrator for a language textbook. Read the user's text aloud exactly as written, word for word, " +
  "in the language it is written in. Do not add, omit, translate, explain or answer anything. Do not greet. " +
  "If the text contains a question, read the question; do not answer it.";

export function buildRealtimeEvents(text: string, voice: string, opts: { slow?: boolean; lang?: string } = {}) {
  if (!text.trim()) throw new Error("empty text");
  const pace = opts.slow ? " Speak slowly and clearly, with short pauses between phrases, for beginners." : "";
  return [
    {
      type: "session.update",
      session: {
        type: "realtime",
        model: "gpt-realtime-2.1-mini",
        output_modalities: ["audio"],
        instructions: VERBATIM_INSTRUCTIONS + pace,
        audio: { output: { format: { type: "audio/pcm", rate: 24000 }, voice } },
      },
    },
    { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    { type: "response.create" },
  ];
}

export interface RealtimeResult { pcm: Uint8Array; transcript: string; done: boolean; error: string | null }

function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Assemble server events (already JSON-parsed) into audio + transcript. Pure: testable without a network. */
export function assembleRealtime(events: Array<Record<string, unknown>>): RealtimeResult {
  const chunks: Uint8Array[] = [];
  let transcript = "", done = false, error: string | null = null;
  for (const e of events) {
    const t = String(e.type ?? "");
    if (t === "response.output_audio.delta" || t === "response.audio.delta") chunks.push(b64(String(e.delta ?? "")));
    else if (t === "response.output_audio_transcript.delta" || t === "response.audio_transcript.delta") transcript += String(e.delta ?? "");
    else if (t === "response.output_audio_transcript.done" || t === "response.audio_transcript.done") transcript = String(e.transcript ?? transcript);
    else if (t === "response.done") done = true;
    else if (t === "error") error = JSON.stringify((e as { error?: unknown }).error ?? e);
  }
  const pcm = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { pcm.set(c, o); o += c.length; }
  return { pcm, transcript, done, error };
}

/** Wrap mono PCM16 (little-endian) in a WAV header so players and storage can use it. */
export function pcm16ToWav(pcm: Uint8Array, rate = 24000): Uint8Array {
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

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onopen: ((ev: unknown) => void) | null;
}

/**
 * Run one verbatim reading. `openSocket` is injected: in Deno it must open REALTIME_URL with
 * the API key from the environment (header support to be confirmed in staging); tests pass a fake.
 */
export function runRealtime(openSocket: () => SocketLike, text: string, voice: string, opts: { slow?: boolean; timeoutMs?: number } = {}): Promise<RealtimeResult> {
  return new Promise((resolve) => {
    const events: Array<Record<string, unknown>> = [];
    const ws = openSocket();
    let finished = false;
    const finish = (err: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      const r = assembleRealtime(events);
      resolve({ ...r, error: err ?? r.error });
    };
    const timer = setTimeout(() => finish("timeout"), opts.timeoutMs ?? 60000);
    ws.onopen = () => { for (const e of buildRealtimeEvents(text, voice, opts)) ws.send(JSON.stringify(e)); };
    ws.onmessage = (ev) => {
      try {
        const e = JSON.parse(String(ev.data));
        events.push(e);
        if (e.type === "response.done") finish(null);
        if (e.type === "error") finish(JSON.stringify(e.error ?? e));
      } catch { finish("bad_event"); }
    };
    ws.onerror = () => finish("socket_error");
    ws.onclose = () => finish(events.some((e) => e.type === "response.done") ? null : "closed_early");
  });
}
