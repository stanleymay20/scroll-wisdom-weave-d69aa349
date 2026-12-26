#!/usr/bin/env node
// CI lifecycle check (v0.7). Reads the single registry (supabase/functions/_shared/speech/models.json).
// --strict: exit 1 if any non-comment reference to a model past its shutdown date has no exact lifecycle guard.
// SPEECH_CHECK_DATE=YYYY-MM-DD overrides today (used in CI to test the day after a shutdown).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { scan } from "./speech-model-scan.mjs";
const models = JSON.parse(readFileSync("supabase/functions/_shared/speech/models.json", "utf8")).models;
const today = process.env.SPEECH_CHECK_DATE || new Date().toISOString().slice(0, 10);
const files = {};
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (f === "node_modules" || f.startsWith(".")) continue; statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|js|mjs|sql|toml)$/.test(f) && !/(_test\.ts|\.test\.tsx?)$/.test(f) && (files[p] = readFileSync(p, "utf8")); } };
for (const d of ["supabase", "src", "scripts"]) { try { walk(d); } catch { /* missing dir */ } }
const hits = scan(files, models, today);
for (const h of hits) console.log(`${h.severity.toUpperCase()}\t${h.state}\t${h.model}\t${h.days} days\t${h.guarded ? "guarded" : "UNGUARDED"}${h.comment ? "\t(comment)" : ""}\t${h.file}:${h.line}`);
const errors = hits.filter((h) => h.severity === "error");
console.log(`${hits.length} reference(s); ${errors.length} unguarded retired reference(s); date ${today}`);
if (process.argv.includes("--strict") && errors.length) process.exit(1);
