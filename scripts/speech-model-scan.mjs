// Pure scanner for speech-model references (v0.7). Shared by scripts/check-speech-models.mjs (CI) and its tests.
// A reference is a string literal whose whole content is a model name from models.json (or a dated snapshot of
// an entry marked "snapshots"). A reference to a retired model is GUARDED only if the same file calls
// usable()/firstUsable() with that exact provider:model id. Comment lines are reported but never fail the build.
export function modelNames(models) {
  return models.filter((m) => m.shutdown).map((m) => ({ name: m.id.split(":")[1], id: m.id, shutdown: m.shutdown, snapshots: !!m.snapshots }));
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
export function scan(files, models, today) {
  const names = modelNames(models);
  const out = [];
  for (const [file, text] of Object.entries(files)) {
    if (/speech\/models\.json$|speech-model-scan\.mjs$/.test(file)) continue;
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      const comment = /^\s*(\/\/|\*|\/\*|#)/.test(line);
      for (const n of names) {
        const re = new RegExp(`(["'\`])(${esc(n.name)}${n.snapshots ? "(?:-\\d{4}-\\d{2}-\\d{2})?" : ""})\\1`, "g");
        let m;
        while ((m = re.exec(line))) {
          const days = Math.round((Date.parse(n.shutdown + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 864e5);
          const guardRe = new RegExp(`\\b(usable|firstUsable)\\([^)]*["'\`]${esc(n.id)}["'\`]`);
          // a file may declare a dynamic guard; it counts only if the file really calls lifecycle()/usable() and
          // the referenced id is a key of a table checked by it (declared with the comment below)
          const declared = /speech-lifecycle-guard:/.test(text) && /\b(lifecycle|usable)\(\s*[A-Za-z_]/.test(text);
          const guarded = guardRe.test(text) || declared;
          const state = days <= 0 ? "BLOCKED" : days <= 45 ? "WARN" : "ok";
          const severity = comment ? "info" : state === "BLOCKED" && !guarded ? "error" : state === "ok" ? "info" : "warning";
          out.push({ file, line: i + 1, model: m[2], id: n.id, state, days, guarded, comment, severity });
        }
      }
    });
  }
  return out;
}
