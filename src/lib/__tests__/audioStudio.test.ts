import { describe, expect, it, vi } from "vitest";
const invoke = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke: (...a: unknown[]) => invoke(...a) } } }));
import { diffSummary, peaks, stablePlaybackUrl, studio, wordDiff, words } from "@/lib/audioStudio";

describe("wordDiff (script vs recognition transcript)", () => {
  it("identical text has no differences", () => {
    expect(diffSummary(wordDiff("Am Freitag habe ich Geburtstag.", "am freitag habe ich geburtstag")).errors).toBe(0);
  });
  it("an umlaut difference is a real difference, not normalised away", () => {
    const d = wordDiff("Das Mädchen", "Das Madchen");
    expect(d).toContainEqual({ op: "changed", ref: "mädchen", hyp: "madchen" });
  });
  it("reports a missing negation and a repeated word", () => {
    const d = wordDiff("Ich komme nicht mit.", "Ich komme mit mit.");
    expect(d.filter((o) => o.op !== "same").length).toBe(1);
    const e = wordDiff("Das kostet drei Euro.", "Das kostet drei drei Euro.");
    expect(e).toContainEqual({ op: "extra", hyp: "drei" });
  });
  it("drops the course's speaker labels before comparing", () => {
    expect(words("| **Lukas:** Am Freitag!")).toEqual(["am", "freitag"]);
  });
});

describe("stable links", () => {
  it("name the track, never a file or version", () => {
    expect(stablePlaybackUrl("cgm-a1-4-03", "https://scrolllibrary.org")).toBe("https://scrolllibrary.org/listen/cgm-a1-4-03");
    expect(() => stablePlaybackUrl("../x")).toThrow();
  });
});

describe("studio()", () => {
  it("calls the edu-audio function with the action in the body", async () => {
    invoke.mockResolvedValueOnce({ data: { ok: true }, error: null });
    await studio("approve", { bookId: "b", trackId: "1.01", speed: "normal", version: 1, verificationId: 3 });
    expect(invoke).toHaveBeenCalledWith("edu-audio", { body: { bookId: "b", trackId: "1.01", speed: "normal", version: 1, verificationId: 3, action: "approve" } });
  });
  it("surfaces the server's refusal reason", async () => {
    invoke.mockResolvedValueOnce({ data: null, error: { message: "Edge Function returned a non-2xx status code", context: new Response(JSON.stringify({ reason: "no valid rights record for this take" })) } });
    await expect(studio("approve", {})).rejects.toThrow("no valid rights record");
  });
});

describe("peaks", () => {
  it("returns one normalised value per bucket", () => {
    const p = peaks(new Float32Array([0, 0.5, -1, 0.25]), 2);
    expect(p).toEqual([0.5, 1]);
  });
});
