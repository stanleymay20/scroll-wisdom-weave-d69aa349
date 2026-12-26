/**
 * Provider-specific spending control (A1.12). Limits are rows in speech_spend_limits (per provider and period, in
 * the unit the provider bills or a conservative proxy) and are enforced by the database function
 * speech_spend_reserve(); nothing in code decides "budget ok" any more. Estimates are conservative upper bounds.
 */
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { findModel } from "./registry.ts";
export type SpendUnit = "characters" | "audio_seconds" | "requests";
export interface SpendRequest { provider: "openai" | "elevenlabs"; model: string; unit: SpendUnit; units: number; key: string }

/** Upper-bound estimate of what one narration request consumes, per provider billing unit. */
export function estimateUnits(provider: "openai" | "elevenlabs", model: string, text: string): { unit: SpendUnit; units: number } {
  const chars = [...text.normalize("NFC")].length;
  if (provider === "elevenlabs") return { unit: "characters", units: chars };
  if (findModel(`${provider}:${model}`)?.api === "realtime") return { unit: "audio_seconds", units: Math.ceil(chars / 8) + 5 }; // ~ 8 chars/s at narration pace, + margin
  return { unit: "characters", units: chars };
}

export type Reservation = { ok: true; id: string; replay: boolean } | { ok: false; reason: string };

export async function reserveSpend(sb: SupabaseClient, r: SpendRequest): Promise<Reservation> {
  const { data, error } = await sb.rpc("speech_spend_reserve", { _provider: r.provider, _model: r.model, _unit: r.unit, _units: r.units, _key: r.key });
  if (error) return { ok: false, reason: /limit/.test(error.message) ? "limit_reached" : /no_limit/.test(error.message) ? "no_limit_configured" : "reserve_failed" };
  const row = Array.isArray(data) ? data[0] : data;
  return { ok: true, id: row.reservation_id, replay: !!row.replay };
}
export async function settleSpend(sb: SupabaseClient, id: string, outcome: "consumed" | "not_consumed" | "uncertain"): Promise<void> {
  const { error } = await sb.rpc("speech_spend_settle", { _reservation_id: id, _outcome: outcome });
  if (error) throw error;
}
