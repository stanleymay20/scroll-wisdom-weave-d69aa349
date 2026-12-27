import { discrepanciesFor } from "../../supabase/functions/_shared/speech/verify";
import { describe, expect, it } from "vitest";
import {
  applyPronunciation, assertMayGenerate, buildRequests, disclosure, estimateCost, exportManifest, GateError, MODELS,
  nextVersion, parseDialogue, sha256Hex, speedFor, storagePath, transition, type TrackVersion,
} from "../../supabase/functions/_shared/edu-audio";

const TODAY = "2026-12-26";
const script = "| **Laura:** Guten Morgen! Wie war's in Graz?\n| **Lukas:** Super! Ich habe lange geschlafen.";
const segs = parseDialogue(script, "de-DE");
const eleven = { Laura: { provider: "elevenlabs" as const, voiceId: "v-laura" }, Lukas: { provider: "elevenlabs" as const, voiceId: "v-lukas" } };
const openai = { Laura: { provider: "openai" as const, voiceId: "nova" }, Lukas: { provider: "openai" as const, voiceId: "onyx" } };
const rights = { provider: "elevenlabs" as const, plan: "Creator", commercialUseConfirmed: true, termsUrl: "https://elevenlabs.io/terms", termsCheckedOn: "2026-12-26", checkedBy: "S. O.-W." };
const err = (f: () => unknown) => { try { f(); } catch (e) { return (e as GateError).code; } return "none"; };

describe("edu-audio core", () => {
  it("parses textbook dialogue markup into speaker segments", () => {
    expect(segs).toEqual([
      { speaker: "Laura", text: "Guten Morgen! Wie war's in Graz?", lang: "de-DE" },
      { speaker: "Lukas", text: "Super! Ich habe lange geschlafen.", lang: "de-DE" },
    ]);
  });
  it("generates slow speech as a separate provider request, clamped to the model range", () => {
    expect(speedFor("slow", MODELS["elevenlabs:eleven_turbo_v2_5"])).toBe(0.8);
    const n = buildRequests(segs, eleven, "elevenlabs:eleven_turbo_v2_5", "normal", [], TODAY);
    const s = buildRequests(segs, eleven, "elevenlabs:eleven_turbo_v2_5", "slow", [], TODAY);
    expect(n[0].body.voice_settings).toEqual({ speed: 1 });
    expect(s[0].body.voice_settings).toEqual({ speed: 0.8 });
    expect(s[0].body.language_code).toBe("de");
  });
  it("does not send language_code to multilingual_v2, which rejects it", () => {
    const r = buildRequests(segs, eleven, "elevenlabs:eleven_multilingual_v2", "normal", [], TODAY);
    expect(r[0].body.language_code).toBeUndefined();
  });
  it("builds one multi-speaker dialogue request for eleven_v3", () => {
    const r = buildRequests(segs, eleven, "elevenlabs:eleven_v3", "normal", [], TODAY);
    expect(r).toHaveLength(1);
    expect(r[0].endpoint).toBe("/v1/text-to-dialogue");
    expect((r[0].body.inputs as unknown[]).length).toBe(2);
  });
  it("refuses OpenAI models after their documented shutdown date", () => {
    expect(err(() => buildRequests(segs, openai, "openai:tts-1", "normal", [], "2027-01-06"))).toBe("model_sunset");
    expect(buildRequests(segs, openai, "openai:tts-1", "slow", [], TODAY)[0].body.speed).toBe(0.8);
  });
  it("uses instructions, not speed, for gpt-4o-mini-tts slow speech", () => {
    const r = buildRequests(segs, openai, "openai:gpt-4o-mini-tts", "slow", [], TODAY);
    expect(r[0].body.speed).toBeUndefined();
    expect(String(r[0].body.instructions)).toMatch(/slowly/);
  });
  it("rejects a voice from another provider and missing voices", () => {
    expect(err(() => buildRequests(segs, openai, "elevenlabs:eleven_v3", "normal", [], TODAY))).toBe("voice_provider");
    expect(err(() => buildRequests(segs, { Laura: eleven.Laura }, "elevenlabs:eleven_v3", "normal", [], TODAY))).toBe("no_voice");
  });
  it("applies pronunciation: alias on all models, phoneme only where supported, whole words only", () => {
    const rules = [{ grapheme: "Graz", alias: "Grahz", ipa: "ɡʁaːts" }];
    expect(applyPronunciation("in Graz und Grazer", rules, MODELS["elevenlabs:eleven_multilingual_v2"])).toBe("in Grahz und Grazer");
    expect(applyPronunciation("in Graz", rules, MODELS["elevenlabs:eleven_v3"])).toContain('<phoneme alphabet="ipa" ph="ɡʁaːts">Graz</phoneme>');
  });
  it("refuses to estimate cost without a verified rate (fails closed)", () => {
    const r = buildRequests(segs, eleven, "elevenlabs:eleven_v3", "normal", [], TODAY);
    expect(err(() => estimateCost(r, "elevenlabs:eleven_v3", {}))).toBe("rate_unknown");
    expect(estimateCost(r, "elevenlabs:eleven_v3", { "elevenlabs:eleven_v3": { eurPerMillionChars: 100, source: "test", checkedOn: TODAY } })).toBeCloseTo(0.0065, 4);
  });
  it("enforces every spending gate", () => {
    const ok = { paidCallsEnabled: true, dryRun: false, budget: { approvedBy: "Stanley", limitEur: 5, spentEur: 0 }, estimateEur: 1, rights };
    expect(err(() => assertMayGenerate(ok))).toBe("none");
    expect(err(() => assertMayGenerate({ ...ok, dryRun: true }))).toBe("dry_run");
    expect(err(() => assertMayGenerate({ ...ok, paidCallsEnabled: false }))).toBe("paid_disabled");
    expect(err(() => assertMayGenerate({ ...ok, budget: { ...ok.budget, approvedBy: " " } }))).toBe("no_approval");
    expect(err(() => assertMayGenerate({ ...ok, budget: { ...ok.budget, spentEur: 4.5 } }))).toBe("over_budget");
    expect(err(() => assertMayGenerate({ ...ok, estimateEur: Number.NaN }))).toBe("bad_estimate");
    expect(err(() => assertMayGenerate({ ...ok, rights: { ...rights, commercialUseConfirmed: false } }))).toBe("rights_unconfirmed");
    expect(err(() => assertMayGenerate({ ...ok, rights: { ...rights, plan: null } }))).toBe("rights_plan");
  });
  it("versions tracks by script checksum and requires a named reviewer and stored audio to approve", async () => {
    const t1 = await sha256Hex(script);
    expect(t1).toMatch(/^[0-9a-f]{64}$/);
    const v1 = nextVersion(null, { bookId: "cgm-a1", trackId: "13.01", speed: "normal", textSha256: t1 });
    expect(v1.version).toBe(1);
    expect(nextVersion(v1, { bookId: "cgm-a1", trackId: "13.01", speed: "normal", textSha256: t1 })).toBe(v1);
    expect(nextVersion(v1, { bookId: "cgm-a1", trackId: "13.01", speed: "normal", textSha256: await sha256Hex(script + "!") }).version).toBe(2);
    let v = transition(v1, "generated", null, TODAY);
    v = transition(v, "in_review", null, TODAY);
    expect(err(() => transition(v, "approved", null, TODAY))).toBe("no_reviewer");
    expect(err(() => transition(v, "approved", "Reviewer", TODAY))).toBe("no_audio");
    expect(err(() => transition(v, "rejected", "Reviewer", TODAY))).toBe("no_reason");
    expect(err(() => transition(v1, "approved", "Reviewer", TODAY))).toBe("bad_transition");
    expect(err(() => transition({ ...v, audioSha256: t1 }, "approved", "Reviewer", TODAY))).toBe("not_verified");
    // v0.7: approval needs checksum-bound evidence and an authenticated approver id, not a boolean
    const REV = "4f1c2a3b-1d2e-4f5a-8b6c-7d8e9f0a1b2c", APP = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
    const ev = { bookId: "cgm-a1", trackId: "13.01", speed: "normal" as const, version: 1, textSha256: t1, audioSha256: t1, providerTranscript: null, asrTranscript: script, asrModel: "whisper-small", discrepancies: discrepanciesFor(script, null, script), adjudications: [], pronunciation: { reviewerId: REV, verdict: "pass" as const, notes: "" } };
    expect(err(() => transition({ ...v, audioSha256: t1 }, "approved", "Reviewer", TODAY, null, { evidence: ev, script }))).toBe("not_verified");
    expect(err(() => transition({ ...v, audioSha256: t1 }, "approved", APP, TODAY, null, { evidence: { ...ev, audioSha256: "c".repeat(64) }, script }))).toBe("not_verified");
    const a = transition({ ...v, audioSha256: t1 }, "approved", APP, TODAY, null, { evidence: ev, script });
    expect(a.state).toBe("approved");
    expect(storagePath(a)).toBe("edu-audio/cgm-a1/13.01/v1/13.01_normal.mp3");
    expect(err(() => storagePath({ ...a, trackId: "../x" }))).toBe("bad_id");
  });
  it("exports only approved latest versions, each with an AI disclosure", () => {
    const base: TrackVersion = { bookId: "cgm-a1", trackId: "13.01", speed: "normal", version: 1, textSha256: "a".repeat(64), audioSha256: "b".repeat(64), state: "approved", reviewer: "R", reviewedAt: TODAY, note: null };
    const d = { "13.01|normal": disclosure("elevenlabs", "Laura") };
    expect(exportManifest("cgm-a1", [base], d).tracks[0].file).toBe("edu-audio/cgm-a1/13.01/v1/13.01_normal.mp3");
    expect(err(() => exportManifest("cgm-a1", [base, { ...base, version: 2, state: "generated" }], d))).toBe("not_approved");
    expect(err(() => exportManifest("cgm-a1", [base], {}))).toBe("no_disclosure");
    expect(disclosure("openai", "nova", "de")).toMatch(/KI-generierte Stimme/);
  });
});
