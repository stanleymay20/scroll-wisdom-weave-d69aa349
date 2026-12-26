// v0.7: the full speech-layer suite runs in Deno (supabase/functions/_shared/speech/speech_test.ts). This vitest file
// keeps a small mirror for the web CI and tests the CI lifecycle scanner, including false positives and negatives.
import { describe, expect, it } from "vitest";
import { lifecycle, usable } from "../../supabase/functions/_shared/speech/registry";
import { assembleRealtime } from "../../supabase/functions/_shared/speech/realtime";
import { planSpeech } from "../../supabase/functions/_shared/speech/router";
import { scan } from "../../scripts/speech-model-scan.mjs";
import MODELS from "../../supabase/functions/_shared/speech/models.json";

const S = (files: Record<string, string>, today = "2027-01-07") => scan(files, MODELS.models, today) as Array<{ file: string; model: string; severity: string; guarded: boolean; comment: boolean }>;

describe("model lifecycle (mirror)", () => {
  it("blocks on the shutdown date and fails closed for unknown models", () => {
    expect(lifecycle("openai:tts-1", "2027-01-06").state).toBe("blocked");
    expect(usable("openai:made-up", "2026-12-26")).toBe(false);
    expect(lifecycle("openai:gpt-4o-mini-tts-2025-03-20", "2027-01-06").state).toBe("blocked");
    expect(planSpeech("educational", [], "2026-12-26").kind).toBe("serve_stored");
  });
  it("rejects an incomplete Realtime response", () => {
    expect(assembleRealtime([{ type: "response.created", response: { id: "r" } }, { type: "response.done", response: { id: "r", status: "incomplete" } }]).status).toBe("rejected");
  });
});

describe("CI lifecycle scanner", () => {
  it("true positive: an unguarded retired model in a request body is an error", () => {
    expect(S({ "a.ts": 'body: JSON.stringify({ model: "tts-1" })' })[0]).toMatchObject({ model: "tts-1", severity: "error", guarded: false });
  });
  it("true positive: dated snapshots and env defaults are found", () => {
    const h = S({ "b.ts": 'const m = Deno.env.get("TTS_MODEL") ?? "gpt-4o-mini-tts-2025-12-15";' });
    expect(h.map((x) => x.model)).toEqual(["gpt-4o-mini-tts-2025-12-15"]);
  });
  it("no false positive: tts-1-hd is not reported as tts-1; a prefix inside a longer string is not a reference", () => {
    const h = S({ "c.ts": 'm("tts-1-hd"); x("gpt-realtime-2.1-mini"); y("my-tts-1-notes")' });
    expect(h.map((x) => x.model)).toEqual(["tts-1-hd"]);
  });
  it("guard must name the exact model: a guard for tts-1 does not cover whisper-1 (v0.6 false negative)", () => {
    const h = S({ "d.ts": 'if (usable("openai:tts-1", d)) call("tts-1"); form.append("model", "whisper-1");' }, "2027-02-27");
    expect(h.find((x) => x.model === "tts-1")?.guarded).toBe(true);
    expect(h.find((x) => x.model === "whisper-1")).toMatchObject({ guarded: false, severity: "error" });
  });
  it("comments are reported as info, never as errors", () => {
    expect(S({ "e.ts": '// old: model "tts-1"' })[0]).toMatchObject({ comment: true, severity: "info" });
  });
  it("a declared dynamic guard counts only if the file really calls lifecycle()/usable()", () => {
    expect(S({ "f.ts": '// speech-lifecycle-guard: table\nconst T = { "openai:tts-1": { model: "tts-1" } }; lifecycle(key, today);' })[0].guarded).toBe(true);
    expect(S({ "g.ts": '// speech-lifecycle-guard: table\nconst T = { model: "tts-1" };' })[0].guarded).toBe(false);
  });
  it("known false negative (documented): an id built at runtime is not detected", () => {
    expect(S({ "h.ts": "const m = `tts-${1}`;" })).toEqual([]);
  });
  it("models before their shutdown are warnings, not errors", () => {
    expect(S({ "i.ts": 'm("whisper-1")' }, "2027-02-01")[0].severity).toBe("warning");
  });
});
