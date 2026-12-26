// Deno mirror of src/test/speech.test.ts (core cases). Run: deno test supabase/functions/_shared/speech/speech_test.ts
import { assertEquals } from "https://deno.land/std@0.190.0/testing/asserts.ts";
import { lifecycle } from "./registry.ts";
import { planSpeech } from "./router.ts";
import { verifyEducationalTake } from "./verify.ts";
Deno.test("tts-1 is blocked on its shutdown date and narration degrades", () => {
  assertEquals(lifecycle("openai:tts-1", "2027-01-06").state, "blocked");
  assertEquals(planSpeech("narration", [{ model: "openai:tts-1", enabled: true }], "2027-01-06", true).kind, "degrade");
});
Deno.test("educational takes are never approved automatically", () => {
  assertEquals(verifyEducationalTake("Hallo", { providerTranscript: "Hallo", asrTranscript: "Hallo", asrModel: "x" }, { reviewer: null, verdict: null }).ok, false);
});
