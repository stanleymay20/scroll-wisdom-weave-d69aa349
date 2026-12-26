import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { encode as base64Encode } from "https://deno.land/std@0.190.0/encoding/base64.ts";
import { gateDenied, gateResponse, recordGateEvent } from "../_shared/usage-gate.ts";
import { BILLING_PLAN_LIMITS, billingPlanFor } from "../_shared/billing-plans.ts";
import { usable } from "../_shared/speech/registry.ts";
import { synthesizeNarration, realtimeConnector, type NarrationResult } from "../_shared/speech/narration.ts";
import { mintClientSecret, socketFactory } from "../_shared/speech/realtime.ts";
import { reserveSpend, settleSpend } from "../_shared/speech/spend.ts";
import { bookReadableByCaller, cachedNarrationBytes, supabaseCacheStore } from "../_shared/speech/cache.ts";
import { enforceDurableRateLimit } from "../_shared/http.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const OPENAI_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"] as const;
type OpenAIVoice = typeof OPENAI_VOICES[number];

serve(async (req) => {
  console.log("[TTS] Request received");

  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  let refundReservation: (() => Promise<void>) | null = null;

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error("Supabase configuration is missing");
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });

    // Paid provider access is authenticated-only. Anonymous callers must never
    // be able to consume OpenAI TTS without durable per-user quota accounting.
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(
        JSON.stringify({ error: "Authentication required for premium voice synthesis." }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    const userId = !userError ? userData?.user?.id ?? null : null;

    if (!userId) {
      console.warn("[TTS] Invalid or expired user session");
      return new Response(
        JSON.stringify({ error: "Authentication required for premium voice synthesis." }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    console.log(`[TTS] Authenticated user: ${userId.slice(0, 8)}...`);

    // v0.9 (A4): durable fair-use limit per user, shared by all edge instances (abuse prevention, not billing).
    const limited = await enforceDurableRateLimit(supabase, { name: "text-to-speech", key: userId, limit: 120, windowSec: 60 });
    if (limited) return new Response(limited.body, { status: limited.status, headers: { ...corsHeaders, ...Object.fromEntries(limited.headers) } });

    // Parse and clean text before quota reservation so the exact charge is known
    // before any paid provider call is attempted.
    const body = await req.json();
    console.log("[TTS] Request params:", { textLength: body.text?.length, voice: body.voice });

    const { text, voice = "alloy", language = "en" } = body;

    if (!text) {
      return new Response(
        JSON.stringify({ error: "Text is required" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");
    if (!OPENAI_API_KEY) {
      return new Response(
        JSON.stringify({ error: "TTS service not configured. Please contact support." }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const maxLength = 4096;
    const truncatedText = text.length > maxLength ? text.slice(0, maxLength) : text;

    const cleanedText = truncatedText
      .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
      .replace(/#{1,6}\s*/g, "")
      .replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1")
      .replace(/`[^`]+`/g, "")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^\s*[-*]\s+/gm, "")
      .replace(/^\s*\d+\.\s+/gm, "")
      .replace(/data:image\/[a-zA-Z+.-]+;base64,[A-Za-z0-9+/=]+/g, " ")
      .replace(/\n{2,}/g, ". ")
      .replace(/\n/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();

    if (!cleanedText) {
      return new Response(
        JSON.stringify({ error: "No readable text found after cleaning" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const selectedVoice: OpenAIVoice = OPENAI_VOICES.includes(voice as OpenAIVoice)
      ? (voice as OpenAIVoice)
      : "alloy";

    const currentMonth = new Date().toISOString().slice(0, 7);
    const estimatedMinutes = Math.max(1, Math.ceil(cleanedText.length / 750));

    // Canonical authority comes from user_roles. profiles.role is legacy and is
    // intentionally never consulted.
    const { data: roleData } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "admin")
      .maybeSingle();
    const isAdmin = !!roleData;

    const { data: subscription } = await supabase
      .from("subscriptions")
      .select("tier,status")
      .eq("user_id", userId)
      .maybeSingle();

    const userPlan = billingPlanFor(
      (subscription?.status === "active" || subscription?.status === "trialing")
        ? subscription.tier
        : "free",
    );
    const audioCreditLimit = BILLING_PLAN_LIMITS[userPlan].audioCreditsPerMonth;
    // One standard narration minute consumes one audio credit. Internally the
    // shared pool is stored in "audio units" where 60 units = 1 credit.
    const requestedAudioUnits = estimatedMinutes * 60;
    const audioUnitLimit = isAdmin ? -1 : audioCreditLimit * 60;

    if (isAdmin) {
      console.log("[TTS] Admin user - unlimited audio pool, usage still tracked");
    }

    const { data: reservationData, error: reservationError } = await supabase.rpc(
      "reserve_billing_usage",
      {
        _user_id: userId,
        _month: currentMonth,
        _metric: "audio_units",
        _units: requestedAudioUnits,
        _base_limit: audioUnitLimit,
      },
    );

    if (reservationError) {
      console.error("[TTS] Quota reservation failed:", reservationError);
      return new Response(
        JSON.stringify({ error: "Unable to verify audio usage right now. Please try again." }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const reservation = (Array.isArray(reservationData) ? reservationData[0] : reservationData) as
      { allowed: boolean; used: number; remaining: number; effective_limit: number } | null;

    if (!reservation) {
      console.error("[TTS] Quota reservation returned no result");
      return new Response(
        JSON.stringify({ error: "Unable to verify audio usage right now. Please try again." }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    if (!reservation.allowed) {
      console.log(`[TTS] Audio pool would be exceeded: ${reservation.used}/${reservation.effective_limit} units (${userPlan})`);
      const gate = gateDenied("AUDIO_LIMIT_REACHED", {
        message: `This request exceeds your remaining audio credits (${audioCreditLimit} credits on ${BILLING_PLAN_LIMITS[userPlan].publicName}).`,
        currentPlan: userPlan,
        usage: {
          audioMinutesUsed: reservation.used / 60,
          audioMinutesLimit: reservation.effective_limit / 60,
        },
      });
      await recordGateEvent(supabase, {
        user_id: userId,
        feature: "tts",
        reason: gate.reason,
        allowed: false,
        plan: userPlan,
        usage_snapshot: {
          usedAudioUnits: reservation.used,
          limitAudioUnits: reservation.effective_limit,
          requestedAudioUnits,
          remainingAudioUnits: reservation.remaining,
        },
      });
      return gateResponse(gate, corsHeaders);
    }

    let reservationActive = true;
    refundReservation = async () => {
      if (!reservationActive) return;
      reservationActive = false;
      const { error: releaseError } = await supabase.rpc("release_billing_usage", {
        _user_id: userId,
        _month: currentMonth,
        _metric: "audio_units",
        _units: requestedAudioUnits,
      });
      if (releaseError) {
        console.error("[TTS] Failed to refund quota reservation:", releaseError);
      }
    };

    console.log(`[TTS] Generating speech: ${cleanedText.length} chars, voice: ${selectedVoice}, reserved: ${estimatedMinutes} min`);

    // ---- v0.6 migration: provider-independent narration (off unless SPEECH_ROUTER=enabled) ----
    const today = new Date().toISOString().slice(0, 10);
    const degrade = async (reason: string) => {
      await refundReservation?.();
      return new Response(
        JSON.stringify({ success: false, fallback: true, reason, error: "Premium voice is temporarily unavailable. Using your device voice." }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    };
    if (Deno.env.get("SPEECH_ROUTER") === "enabled") {
      const synth = () => synthesizeNarration(
        { text: cleanedText, voice: selectedVoice, today },
        {
          OPENAI_API_KEY, ELEVENLABS_API_KEY: Deno.env.get("ELEVENLABS_API_KEY") ?? undefined,
          ELEVENLABS_NARRATION_VOICE: Deno.env.get("ELEVENLABS_NARRATION_VOICE") ?? undefined,
          SPEECH_ENABLE_ELEVENLABS: Deno.env.get("SPEECH_ENABLE_ELEVENLABS") ?? undefined,
          SPEECH_ENABLE_REALTIME: Deno.env.get("SPEECH_ENABLE_REALTIME") ?? undefined,
          SPEECH_ENABLE_LEGACY_OPENAI: Deno.env.get("SPEECH_ENABLE_LEGACY_OPENAI") ?? undefined,
        },
        {
          fetch,
          // v0.7: short-lived client secret (Authorization header over fetch) -> subprotocol WebSocket auth
          connectRealtime: realtimeConnector(fetch, OPENAI_API_KEY ?? undefined, mintClientSecret, (s) => socketFactory(s)),
          spend: { reserve: (r) => reserveSpend(supabase, r), settle: (id, o) => settleSpend(supabase, id, o) },
          requestKey: crypto.randomUUID(),
        },
      );
      // v0.8 narration cache: only for book narration, only when enabled, and only after the CALLER'S own token has
      // shown (through the books table's RLS) that they may read this book. Tutoring and typed text are never cached.
      const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
      let contentVersion: string | null = null;
      if (Deno.env.get("SPEECH_CACHE") === "enabled" && body.useCase === "narration" && typeof body.bookId === "string" && anonKey) {
        const caller = createClient(Deno.env.get("SUPABASE_URL")!, anonKey, { auth: { persistSession: false }, global: { headers: { Authorization: authHeader } } });
        contentVersion = await bookReadableByCaller(caller, body.bookId);
      }
      let r: NarrationResult;
      let cacheHit = false;
      if (contentVersion) {
        const held: { routed: NarrationResult | null } = { routed: null };
        const hex = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
        try {
          const c = await cachedNarrationBytes(supabaseCacheStore(supabase), { useCase: "narration", scope: `book:${body.bookId}`, contentVersion, provider: "router", model: "narration", voice: selectedVoice, speed: 1, lang: String(language ?? "en"), text: cleanedText, now: new Date().toISOString() },
            async () => {
              const g = await synth();
              held.routed = g;
              if (!g.ok) throw new Error("router_failed");
              return { audio: g.audio, contentType: g.contentType, audioSha256: await hex(g.audio) };
            }, hex);
          cacheHit = c.hit;
          if (cacheHit) {
            // v0.9 author policy (A4): replaying cached narration consumes no generation credits.
            await refundReservation?.();
          }
          r = held.routed ?? { ok: true, audio: c.audio, contentType: c.contentType, provider: "cache", model: "cache", transcript: null, warnings: [] };
        } catch {
          // a cache problem never blocks narration; a provider failure is reported once, not retried here
          r = held.routed ?? await synth();
        }
      } else {
        r = await synth();
      }
      if (r.warnings.length) console.warn("[TTS] router warnings:", r.warnings.join("; "));
      if (!r.ok) return await degrade(r.reason === "all_providers_failed" ? "PROVIDER_UNAVAILABLE" : "NO_USABLE_PROVIDER");
      // v0.9 (A4): separate metrics for generation, cached playback and storage (append-only; never blocks playback)
      const ev = cacheHit
        ? [{ user_id: userId, kind: "playback_cached", provider: "cache", model: "", scope: contentVersion ? `book:${body.bookId}` : null, units: cleanedText.length, unit: "characters", credits_charged: false }]
        : [{ user_id: userId, kind: "generation", provider: r.provider, model: r.model, scope: contentVersion ? `book:${body.bookId}` : null, units: cleanedText.length, unit: "characters", credits_charged: true },
           ...(contentVersion ? [{ user_id: userId, kind: "storage_write", provider: "supabase", model: "", scope: `book:${body.bookId}`, units: r.audio.length, unit: "bytes", credits_charged: false }] : [])];
      const evr = await supabase.from("speech_usage_events").insert(ev);
      if (evr.error) console.warn("[TTS] usage event not recorded", evr.error.message);
      return new Response(
        JSON.stringify({
          success: true, audioContent: base64Encode(r.audio), contentType: r.contentType, voice: selectedVoice, method: cacheHit ? "cache" : r.provider, cached: cacheHit, creditsCharged: !cacheHit,
          charCount: cleanedText.length, minutesUsed: estimatedMinutes, totalMinutesUsed: reservation.used / 60,
          remainingMinutes: reservation.remaining / 60, audioCreditsUsed: reservation.used / 60,
          audioCreditsRemaining: reservation.remaining < 0 ? -1 : reservation.remaining / 60,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    // Legacy path: never call a model after its documented shutdown; degrade to the device voice instead.
    if (!usable("openai:tts-1", today)) return await degrade("MODEL_RETIRED");

    let response: Response | null = null;
    let lastError = "";
    const maxRetries = 2;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        response = await fetch("https://api.openai.com/v1/audio/speech", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${OPENAI_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "tts-1",
            input: cleanedText,
            voice: selectedVoice,
            response_format: "mp3",
          }),
        });

        if (response.ok) break;

        const errorData = await response.text();
        console.error(`[TTS] OpenAI error (attempt ${attempt + 1}):`, response.status, errorData);

        let msg = "Text-to-speech temporarily unavailable. Please try again later.";

        try {
          const parsed = JSON.parse(errorData);
          if (response.status === 429) {
            if (parsed.error?.code === "insufficient_quota" || parsed.error?.type === "insufficient_quota") {
              msg = "TTS service quota exhausted. The API key needs additional credits. Please contact support.";
              lastError = msg;
              break;
            }
            msg = "TTS service is temporarily busy. Please wait and try again.";
            if (attempt < maxRetries) {
              await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
              continue;
            }
          } else if (response.status === 401 || parsed.error?.code === "billing_not_active") {
            msg = "TTS service configuration issue. Please contact support.";
            lastError = msg;
            break;
          } else if (response.status === 400) {
            msg = "Invalid text for speech synthesis. Try with different content.";
            lastError = msg;
            break;
          }
        } catch { /* keep default */ }

        lastError = msg;

        if (![429, 500, 503].includes(response.status)) break;
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      } catch (fetchError) {
        console.error(`[TTS] Fetch error (attempt ${attempt + 1}):`, fetchError);
        lastError = "Network error connecting to TTS service. Please try again.";
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
    }

    if (!response || !response.ok) {
      await refundReservation();

      const isQuotaExhausted =
        /quota|insufficient|billing|credits/i.test(lastError || "") ||
        response?.status === 402;
      const isProviderDown = response?.status === 503 || response?.status === 500 || !response;

      if (isQuotaExhausted || isProviderDown) {
        await recordGateEvent(supabase, {
          user_id: userId,
          feature: "tts",
          reason: "SERVICE_UNAVAILABLE",
          allowed: false,
          plan: userPlan,
          usage_snapshot: { providerStatus: response?.status ?? 0, lastError },
        });
        return new Response(
          JSON.stringify({
            success: false,
            fallback: true,
            reason: isQuotaExhausted ? "PROVIDER_QUOTA_EXHAUSTED" : "PROVIDER_UNAVAILABLE",
            error: "Premium voice is temporarily unavailable. Using your device voice.",
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({ error: lastError || "TTS service unavailable." }),
        { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const audioBuffer = await response.arrayBuffer();
    console.log(`[TTS] Received ${audioBuffer.byteLength} bytes`);

    const base64Audio = base64Encode(audioBuffer);

    // Successful provider generation consumes the reservation. There is no
    // second direct tts_usage write here; the database reservation is canonical.
    console.log(`[TTS] Success. Audio usage: ${reservation.used}/${reservation.effective_limit} units`);

    return new Response(
      JSON.stringify({
        success: true,
        audioContent: base64Audio,
        contentType: "audio/mpeg",
        voice: selectedVoice,
        method: "openai-tts",
        charCount: cleanedText.length,
        minutesUsed: estimatedMinutes,
        totalMinutesUsed: reservation.used / 60,
        remainingMinutes: reservation.remaining / 60,
        audioCreditsUsed: reservation.used / 60,
        audioCreditsRemaining: reservation.remaining < 0 ? -1 : reservation.remaining / 60,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (error) {
    if (refundReservation) {
      try {
        await refundReservation();
      } catch (refundError) {
        console.error("[TTS] Reservation refund failed during exception handling:", refundError);
      }
    }
    console.error("[TTS] Error:", error);
    return new Response(
      JSON.stringify({ error: "TTS service error. Please try again later." }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
