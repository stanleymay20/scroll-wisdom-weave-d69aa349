// Frontend test of the REAL TTSMiniPlayer component in jsdom. Mocked: supabase client, entitlements,
// global audio context, network (fetch) and window.speechSynthesis. jsdom is not a browser: audio
// decoding, autoplay policy and real speech output are NOT exercised.
import { render, waitFor, cleanup } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invoke = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { access_token: "user-jwt" } } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
    functions: { invoke: (...a: unknown[]) => invoke(...a) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }), insert: async () => ({}), upsert: async () => ({}) }),
    rpc: async () => ({ data: null, error: null }),
  },
}));
vi.mock("@/hooks/useEntitlements", () => { const e = { isAdmin: false, isPaid: true, canUseTTS: true, isPremium: true, loading: false }; return { useEntitlements: () => e }; });
// Stable references, as the real context provides (a fresh object per render would re-run effects).
vi.mock("@/contexts/AudioContext", () => {
  const ctx = { audioRef: { current: null }, update: () => {}, stopAndClear: () => {}, registerControls: () => () => {} };
  return { useGlobalAudio: () => ctx };
});
vi.mock("@/hooks/use-toast", () => { const t = { toast: () => {} }; return { useToast: () => t }; });

const spoken: string[] = [];
class FakeUtterance { onstart?: () => void; onend?: () => void; onerror?: () => void; lang = ""; volume = 1; rate = 1; pitch = 1; constructor(public text: string) {} }
beforeEach(() => {
  spoken.length = 0; invoke.mockReset();
  Object.assign(window, { SpeechSynthesisUtterance: FakeUtterance });
  Object.assign(window, { speechSynthesis: {
    speaking: false, pending: false, paused: false,
    cancel() {}, pause() {}, resume() {}, getVoices: () => [],
    speak(u: FakeUtterance) { spoken.push(u.text); setTimeout(() => { u.onstart?.(); u.onend?.(); }, 5); },
  } });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const text = Array.from({ length: 12 }, (_, i) => `Das ist Satz Nummer ${i + 1} in diesem Kapitel, und er ist absichtlich ziemlich lang.`).join(" ");

const fallbackBody = { success: false, fallback: true, reason: "MODEL_RETIRED" };
async function play() {
  vi.resetModules();
  const { TTSMiniPlayer } = await import("@/components/audio/TTSMiniPlayer");
  render(<TTSMiniPlayer chapterText={text} autoPlay language="de" onClose={() => {}} bookId="b" chapterId="c" />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0), { timeout: 8000 });
  await waitFor(() => expect(spoken.join(" ").replace(/\s+/g, " ").trim()).toBe(text), { timeout: 15000 });
}

describe("browser speech fallback through the real TTSMiniPlayer", () => {
  it("direct transport: fallback:true switches to device voice, speaks all chunks in order, stops calling the provider", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://fake.supabase.local");
    vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "pk");
    const fetchSpy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(fallbackBody), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchSpy);
    await play();
    expect(fetchSpy.mock.calls.length).toBe(1);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/functions/v1/text-to-speech");
    expect(invoke).not.toHaveBeenCalled();
    vi.unstubAllEnvs(); vi.unstubAllGlobals();
  }, 30000);

  it("SDK transport (no direct URL configured): same fallback behaviour via functions.invoke", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "");
    invoke.mockResolvedValue({ data: fallbackBody, error: null });
    await play();
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  }, 30000);

  it("control: without fallback flag a provider error does NOT silently switch to device voice", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "");
    invoke.mockResolvedValue({ data: { error: "boom" }, error: null });
    vi.resetModules();
    const { TTSMiniPlayer } = await import("@/components/audio/TTSMiniPlayer");
    render(<TTSMiniPlayer chapterText={text} autoPlay language="de" onClose={() => {}} />);
    await new Promise((r) => setTimeout(r, 6000));
    expect(spoken.length).toBe(0);
    vi.unstubAllEnvs();
  }, 30000);
});
