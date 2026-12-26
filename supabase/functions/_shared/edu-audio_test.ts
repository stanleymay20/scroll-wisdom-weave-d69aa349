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
