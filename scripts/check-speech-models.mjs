#!/usr/bin/env node
// Lists hard-coded speech model ids that are deprecated, with days to shutdown.
// Keep in step with supabase/functions/_shared/speech/registry.ts. Exit 1 only with --strict
// when a referenced model is past its shutdown date and not behind the lifecycle guard.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const SUNSET = { "tts-1": "2027-01-06", "tts-1-hd": "2027-01-06", "gpt-4o-mini-tts": "2027-01-06", "whisper-1": "2027-02-26", "gpt-4o-transcribe": "2027-02-26", "gpt-4o-mini-transcribe": "2027-02-26" };
const today = process.env.SPEECH_CHECK_DATE || new Date().toISOString().slice(0, 10);
const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (f === "node_modules" || f.startsWith(".")) continue; statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|js|mjs)$/.test(f) && files.push(p); } };
walk("supabase/functions"); walk("src");
let blockedUnguarded = 0;
for (const f of files) {
  if (f.includes("_shared/speech/registry") || f.includes("/test")) continue;
  const text = readFileSync(f, "utf8");
  text.split("\n").forEach((l, i) => {
    for (const [m, d] of Object.entries(SUNSET)) {
      if (new RegExp(`["'\`]${m.replace(/[.-]/g, "\\$&")}["'\`]`).test(l)) {
        const days = Math.round((Date.parse(d) - Date.parse(today)) / 864e5);
        const guarded = /usable\(|speech\/registry|sunset:|planSpeech\(/.test(text);
        if (days <= 0 && !guarded) blockedUnguarded++;
        console.log(`${days <= 0 ? "BLOCKED" : days <= 45 ? "WARN" : "ok"}\t${m}\t${days} days\t${guarded ? "guarded" : "UNGUARDED"}\t${f}:${i + 1}`);
      }
    }
  });
}
if (process.argv.includes("--strict") && blockedUnguarded) { console.error(`${blockedUnguarded} retired model reference(s) without a lifecycle guard`); process.exit(1); }
