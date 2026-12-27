// Deno mirror of src/test/eduAudio.test.ts (core gates). Run: deno test supabase/functions/_shared/edu-audio_test.ts
import { assertEquals, assertThrows } from "https://deno.land/std@0.190.0/testing/asserts.ts";
import { assertMayGenerate, buildRequests, estimateCost, GateError, parseDialogue } from "./edu-audio.ts";
const rights = { provider: "elevenlabs" as const, plan: "Creator", commercialUseConfirmed: true, termsUrl: "https://elevenlabs.io/terms", termsCheckedOn: "2026-12-26", checkedBy: "x" };
Deno.test("dry run and disabled paid calls never pass", () => {
  const ok = { paidCallsEnabled: true, dryRun: false, budget: { approvedBy: "x", limitEur: 1, spentEur: 0 }, estimateEur: 0.5, rights };
  assertThrows(() => assertMayGenerate({ ...ok, dryRun: true }), GateError);
  assertThrows(() => assertMayGenerate({ ...ok, paidCallsEnabled: false }), GateError);
  assertThrows(() => assertMayGenerate({ ...ok, estimateEur: 0.6, budget: { ...ok.budget, spentEur: 0.5 } }), GateError);
});
Deno.test("slow speech is a separate request and cost needs a verified rate", () => {
  const segs = parseDialogue("| **Laura:** Hallo!", "de-DE");
  const v = { Laura: { provider: "elevenlabs" as const, voiceId: "v" } };
  const r = buildRequests(segs, v, "elevenlabs:eleven_turbo_v2_5", "slow", [], "2026-12-26");
  assertEquals(r[0].body.voice_settings, { speed: 0.8 });
  assertThrows(() => estimateCost(r, "elevenlabs:eleven_turbo_v2_5", {}), GateError);
});
// v0.7 (A1.15 audit): the v0.6 Deno file never exercised transition(); these cover the evidence-bound approval.
import { nextVersion, sha256Hex, transition } from "./edu-audio.ts";
import { discrepanciesFor } from "./speech/verify.ts";
Deno.test("approval needs checksum-bound evidence and an authenticated approver; a boolean no longer works", async () => {
  const script = "| **Lukas:** Ich bin nach Wien gefahren.";
  const t = await sha256Hex(script);
  let v = nextVersion(null, { bookId: "cgm-a1", trackId: "13.01", speed: "normal", textSha256: t });
  v = transition(transition(v, "generated", null, "2027-01-07"), "in_review", null, "2027-01-07");
  v = { ...v, audioSha256: "b".repeat(64) };
  const REV = "4f1c2a3b-1d2e-4f5a-8b6c-7d8e9f0a1b2c", APP = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
  const ev = { bookId: "cgm-a1", trackId: "13.01", speed: "normal" as const, version: 1, textSha256: t, audioSha256: "b".repeat(64), providerTranscript: null, asrTranscript: "Lukas Ich bin nach Wien gefahren", asrModel: "whisper-small", discrepancies: discrepanciesFor(script, null, "Lukas Ich bin nach Wien gefahren"), adjudications: [], pronunciation: { reviewerId: REV, verdict: "pass" as const, notes: "" } };
  assertThrows(() => transition(v, "approved", APP, "2027-01-07", null, { ok: true } as unknown as Parameters<typeof transition>[5]), GateError);
  assertThrows(() => transition(v, "approved", APP, "2027-01-07", null, { evidence: { ...ev, audioSha256: "c".repeat(64) }, script }), GateError);
  assertEquals(transition(v, "approved", APP, "2027-01-07", null, { evidence: ev, script }).state, "approved");
});
