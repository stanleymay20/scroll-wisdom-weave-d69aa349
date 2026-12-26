// Fails CI if any Edge Function sends a retired OpenAI speech model without the lifecycle guard.
// Rule: in every file that sends model "tts-1", "tts-1-hd" or "whisper-1" to a provider (model: "…" or
// append("model", "…")), the file must import guardModel from _shared/speech-lifecycle.ts and call
// guardModel("<that model>") BEFORE the first send. The registry file itself and tests are exempt.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const RETIRED = ["tts-1-hd", "tts-1", "whisper-1"];
const root = "supabase/functions";
const files = [];
(function walk(d) { for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith(".ts") && !p.endsWith("_test.ts")) files.push(p); } })(root);
const problems = [];
for (const f of files) {
  if (f.endsWith("_shared/speech-lifecycle.ts")) continue;
  const t = readFileSync(f, "utf8");
  for (const m of RETIRED) {
    // a "send" is the model inside a request body (JSON.stringify within the previous 300 characters) or a form field;
    // records such as usage_snapshot: { model: "tts-1", modelRetired: true } are not sends.
    const send = new RegExp(`(model\\s*:\\s*["']${m}["']|append\\(\\s*["']model["']\\s*,\\s*["']${m}["'])`, "g");
    let hit = null;
    for (const x of t.matchAll(send)) {
      const before = t.slice(Math.max(0, x.index - 300), x.index);
      if (x[0].startsWith("append") || (/JSON\.stringify\(/.test(before) && !/usage_snapshot\s*:\s*\{[^}]*$/.test(before))) { hit = x; break; }
    }
    if (!hit) continue;
    const guard = t.indexOf(`guardModel("${m}")`);
    if (!/import\s*\{[^}]*\bguardModel\b[^}]*\}\s*from\s*["'][./]*_shared\/speech-lifecycle\.ts["']/.test(t)) problems.push(`${f}: sends ${m} but does not import guardModel`);
    else if (guard < 0 || guard > hit.index) problems.push(`${f}: sends ${m} before (or without) guardModel("${m}")`);
  }
}
if (problems.length) { console.error("Retired speech model sent without the lifecycle guard:\n  " + problems.join("\n  ")); process.exit(1); }
console.log(`Retired speech model guard: ${files.length} Edge files scanned; every send of ${RETIRED.join(", ")} is guarded.`);
