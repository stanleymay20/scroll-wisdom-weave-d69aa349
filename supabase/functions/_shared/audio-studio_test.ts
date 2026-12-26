import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { checkSlug, checkTrackId, publicPath, REPETITION_POLICIES, stableSlug } from "./audio-studio.ts";

Deno.test("stableSlug is lower-case, readable and independent of version", () => {
  assertEquals(stableSlug("cgm-a1", "4.03"), "cgm-a1-4-03");
  assertEquals(stableSlug("cgm-a1", "C5.01"), "cgm-a1-c5-01");
  assertEquals(checkSlug(stableSlug("kw-en", "ch01-intro")), true);
});
Deno.test("track ids accept any book's scheme but no path tricks", () => {
  for (const ok of ["4.03", "C5.01", "ch01-intro", "13.01b"]) assertEquals(checkTrackId(ok), true, ok);
  for (const bad of ["../x", "a/b", "", ".hidden", "x".repeat(65)]) assertEquals(checkTrackId(bad), false, bad);
});
Deno.test("publicPath validates every part", () => {
  assertEquals(publicPath("cgm-a1", "13.01", "slow", 2, "mp3"), "cgm-a1/13.01/slow-v2.mp3");
  assertThrows(() => publicPath("cgm-a1", "13.01", "fast", 1, "mp3"));
  assertThrows(() => publicPath("cgm/a1", "13.01", "normal", 1, "mp3"));
  assertThrows(() => publicPath("cgm-a1", "13.01", "normal", 0, "mp3"));
});
Deno.test("only single-instance repetition policies exist (v0.8 author decision)", () => {
  for (const p of REPETITION_POLICIES) assertEquals(p.startsWith("single_instance_"), true);
});
