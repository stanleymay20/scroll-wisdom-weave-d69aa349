/**
 * Audio Production Studio (v0.8) — admin only.
 * Books, chapters, tracks and versioned scripts; characters and voices; a generation queue with cost estimates and
 * the server's hard spending gates; human recordings with rights records; side-by-side script and recognition
 * transcript with word-level differences; authenticated review, adjudication, pronunciation notes, approval and
 * rejection; publishing with stable links and QR codes; reporting and the audit trail.
 * Reads use the admin RLS policies; every write goes through the edu-audio Edge Function (src/lib/audioStudio.ts).
 * Nothing here is approved automatically: approval needs evidence, a pronunciation review and a second admin.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { QRCodeSVG } from "qrcode.react";
import { supabase } from "@/integrations/supabase/client";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/hooks/use-toast";
import { diffSummary, fileToBase64, peaks, REPETITION_LABEL, stablePlaybackUrl, studio, wordDiff } from "@/lib/audioStudio";
import { AudioLines, BookOpen, ListChecks, Mic, RefreshCw, Send, ShieldCheck } from "lucide-react";

// The studio tables are newer than the generated Supabase types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as unknown as { from: (t: string) => any };
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function load(table: string, build?: (q: any) => any): Promise<Row[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  let q = db.from(table).select("*");
  if (build) q = build(q);
  const { data, error } = await q;
  if (error) throw error;
  return data ?? [];
}
function useRows(table: string, build?: (q: any) => any, deps: unknown[] = []) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const [rows, setRows] = useState<Row[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(() => {
    setLoading(true);
    load(table, build).then((r) => { setRows(r); setErr(null); }).catch((e) => setErr(String(e.message ?? e))).finally(() => setLoading(false));
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { reload(); }, [reload]);
  return { table, rows, err, loading, reload };
}
type RowSet = ReturnType<typeof useRows>;
/** v0.9: one place per tab that says when data is loading, which load failed and why, and offers a retry. */
function LoadState({ sets }: { sets: RowSet[] }) {
  const failed = sets.filter((x) => x.err);
  const busy = sets.some((x) => x.loading);
  if (!busy && !failed.length) return null;
  return (
    <div className="space-y-2" aria-live="polite">
      {busy && <p role="status" aria-busy="true" className="text-sm text-muted-foreground">Loading…</p>}
      {failed.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 p-2 text-sm text-destructive">
          <span>Could not load {failed.map((x) => x.table.replace("edu_audio_", "")).join(", ")}: {failed[0].err}</span>
          <Button size="sm" variant="outline" onClick={() => failed.forEach((x) => x.reload())}><RefreshCw className="mr-1 h-4 w-4" />Retry</Button>
        </div>
      )}
    </div>
  );
}
/** v0.9: a button for actions that call the server. It is disabled while its request runs, so a second click sends nothing. */
function AsyncButton({ onClick, disabled, children, ...rest }: Omit<ComponentProps<typeof Button>, "onClick"> & { onClick: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button {...rest} disabled={disabled || busy} aria-busy={busy || undefined} onClick={async () => { if (busy) return; setBusy(true); try { await onClick(); } finally { setBusy(false); } }}>
      {children}
    </Button>
  );
}
async function act(label: string, fn: () => Promise<unknown>, after?: () => void) {
  try { await fn(); toast({ title: label }); after?.(); }
  catch (e) { toast({ title: `${label} refused`, description: String((e as Error).message), variant: "destructive" }); }
}
const stateTone: Record<string, "default" | "secondary" | "destructive" | "outline"> = { approved: "default", in_review: "secondary", generated: "outline", rejected: "destructive", retired: "outline" };

// ---------------------------------------------------------------- books, tracks, scripts, characters
function BooksTab({ book, setBook }: { book: string; setBook: (b: string) => void }) {
  const books = useRows("edu_audio_books", (q) => q.order("book_id"));
  const tracks = useRows("edu_audio_track_meta", (q) => q.eq("book_id", book).order("track_id"), [book]);
  const chars = useRows("edu_audio_characters", (q) => q.eq("book_id", book).order("name"), [book]);
  const [nb, setNb] = useState({ bookId: "", title: "", language: "de" });
  const [sc, setSc] = useState({ trackId: "", title: "", chapterId: "", purpose: "practice", repetitionPolicy: "single_instance_learner_replay", script: "", sourceRef: "" });
  const [ch, setCh] = useState({ name: "", provider: "elevenlabs", voiceId: "", voiceLabel: "", description: "" });
  return (
    <div className="space-y-3">
    <LoadState sets={[books, tracks, chars]} />
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader><CardTitle className="text-base">Books</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {books.rows.map((b) => (
              <Button key={b.book_id} size="sm" variant={b.book_id === book ? "default" : "outline"} onClick={() => setBook(b.book_id)}>
                {b.title} <span className="ml-1 text-xs">{b.language}</span>
              </Button>
            ))}
          </div>
          <div className="grid grid-cols-3 gap-2">
            <Input aria-label="Book id" placeholder="book-id" value={nb.bookId} onChange={(e) => setNb({ ...nb, bookId: e.target.value })} />
            <Input aria-label="Title" placeholder="Title" value={nb.title} onChange={(e) => setNb({ ...nb, title: e.target.value })} />
            <Input aria-label="Language" placeholder="de" value={nb.language} onChange={(e) => setNb({ ...nb, language: e.target.value })} />
          </div>
          <AsyncButton size="sm" onClick={() => act("Book saved", () => studio("upsert_book", nb), books.reload)}>Save book</AsyncButton>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle className="text-base">Characters and voices{book ? ` · ${book}` : ""}</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Provider</TableHead><TableHead>Voice</TableHead></TableRow></TableHeader>
            <TableBody>{chars.rows.map((c) => <TableRow key={c.name}><TableCell>{c.name}</TableCell><TableCell>{c.provider}</TableCell><TableCell>{c.voice_label || c.voice_id}</TableCell></TableRow>)}</TableBody>
          </Table>
          <div className="grid grid-cols-2 gap-2">
            <Input aria-label="Character name" placeholder="Name" value={ch.name} onChange={(e) => setCh({ ...ch, name: e.target.value })} />
            <select aria-label="Provider" className="h-10 rounded-md border bg-background px-2 text-sm" value={ch.provider} onChange={(e) => setCh({ ...ch, provider: e.target.value })}>
              {["elevenlabs", "openai", "human", "browser"].map((p) => <option key={p}>{p}</option>)}
            </select>
            <Input aria-label="Voice id" placeholder="Voice id" value={ch.voiceId} onChange={(e) => setCh({ ...ch, voiceId: e.target.value })} />
            <Input aria-label="Voice label" placeholder="Voice label" value={ch.voiceLabel} onChange={(e) => setCh({ ...ch, voiceLabel: e.target.value })} />
          </div>
          <AsyncButton size="sm" disabled={!book} onClick={() => act("Character saved", () => studio("upsert_character", { bookId: book, ...ch }), chars.reload)}>Save character</AsyncButton>
        </CardContent>
      </Card>
      <Card className="lg:col-span-2">
        <CardHeader><CardTitle className="text-base">Tracks and script versions</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <Table>
            <TableHeader><TableRow><TableHead>Track</TableHead><TableHead>Title</TableHead><TableHead>Purpose</TableHead><TableHead>Repetition</TableHead><TableHead>Stable link</TableHead></TableRow></TableHeader>
            <TableBody>{tracks.rows.map((t) => (
              <TableRow key={t.track_id}>
                <TableCell className="font-mono">{t.track_id}</TableCell><TableCell>{t.title}</TableCell>
                <TableCell><Badge variant={t.purpose === "exam" ? "destructive" : "secondary"}>{t.purpose}</Badge></TableCell>
                <TableCell className="text-xs">{REPETITION_LABEL[t.repetition_policy]}</TableCell>
                <TableCell className="font-mono text-xs">/listen/{t.stable_slug}</TableCell>
              </TableRow>))}
            </TableBody>
          </Table>
          <div className="grid gap-2 md:grid-cols-3">
            <Input aria-label="Track id" placeholder="Track id (e.g. 4.03)" value={sc.trackId} onChange={(e) => setSc({ ...sc, trackId: e.target.value })} />
            <Input aria-label="Track title" placeholder="Title" value={sc.title} onChange={(e) => setSc({ ...sc, title: e.target.value })} />
            <Input aria-label="Source reference" placeholder="Source (e.g. src/41_unit4.md, Übung 4.3)" value={sc.sourceRef} onChange={(e) => setSc({ ...sc, sourceRef: e.target.value })} />
            <select aria-label="Purpose" className="h-10 rounded-md border bg-background px-2 text-sm" value={sc.purpose} onChange={(e) => setSc({ ...sc, purpose: e.target.value, repetitionPolicy: e.target.value === "exam" ? "single_instance_teacher_plays_twice" : "single_instance_learner_replay" })}>
              <option value="practice">practice</option><option value="exam">exam</option>
            </select>
            <select aria-label="Repetition policy" className="h-10 rounded-md border bg-background px-2 text-sm md:col-span-2" value={sc.repetitionPolicy} onChange={(e) => setSc({ ...sc, repetitionPolicy: e.target.value })}>
              {Object.entries(REPETITION_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <Textarea aria-label="Script" rows={6} placeholder={"| **Lukas:** Am Freitag, dem 3. Oktober, habe ich Geburtstag."} value={sc.script} onChange={(e) => setSc({ ...sc, script: e.target.value })} />
          <p className="text-xs text-muted-foreground">Each recording holds one instance of every line. Repetition is set by the policy above, not recorded into the file.</p>
          <AsyncButton size="sm" disabled={!book} onClick={() => act("Script imported", async () => { const r = await studio<{ version?: number; unchanged?: boolean }>("import_script", { bookId: book, ...sc }); toast({ title: r.unchanged ? `Unchanged (version ${r.version})` : `Script version ${r.version}` }); }, tracks.reload)}>Import script version</AsyncButton>
        </CardContent>
      </Card>
    </div>
    </div>
  );
}

// ---------------------------------------------------------------- generation queue and cost
function QueueTab({ book }: { book: string }) {
  const jobs = useRows("edu_audio_jobs", (q) => q.eq("book_id", book).order("created_at", { ascending: false }).limit(100), [book]);
  const chars = useRows("edu_audio_characters", (q) => q.eq("book_id", book), [book]);
  const [f, setF] = useState({ trackId: "", scriptVersion: "1", modelKey: "elevenlabs:eleven_v3", budgetId: "", slow: true });
  const [plan, setPlan] = useState<Row | null>(null);
  const voices = useMemo(() => Object.fromEntries(chars.rows.filter((c) => c.provider === "openai" || c.provider === "elevenlabs").map((c) => [c.name, { provider: c.provider, voiceId: c.voice_id }])), [chars.rows]);
  const speeds = f.slow ? ["normal", "slow"] : ["normal"];
  const estimate = async () => {
    const { data } = await db.from("edu_audio_scripts").select("script").eq("book_id", book).eq("track_id", f.trackId).eq("version", Number(f.scriptVersion)).maybeSingle();
    if (!data) throw new Error("script version not found");
    const { data: b } = await db.from("edu_audio_books").select("language").eq("book_id", book).maybeSingle();
    setPlan(await studio("generate", { bookId: book, trackId: f.trackId, script: data.script, lang: b?.language ?? "de", voices, modelKey: f.modelKey, speeds, dryRun: true, budgetId: f.budgetId || undefined }));
  };
  return (
    <div className="space-y-3">
    <LoadState sets={[jobs, chars]} />
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle className="text-base">Queue a recording</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-2 md:grid-cols-4">
            <Input aria-label="Track id" placeholder="Track id" value={f.trackId} onChange={(e) => setF({ ...f, trackId: e.target.value })} />
            <Input aria-label="Script version" placeholder="Script version" value={f.scriptVersion} onChange={(e) => setF({ ...f, scriptVersion: e.target.value })} />
            <Input aria-label="Model" placeholder="Model key" value={f.modelKey} onChange={(e) => setF({ ...f, modelKey: e.target.value })} />
            <Input aria-label="Budget id" placeholder="Approved budget id" value={f.budgetId} onChange={(e) => setF({ ...f, budgetId: e.target.value })} />
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.slow} onChange={(e) => setF({ ...f, slow: e.target.checked })} /> Also generate a separate slow recording</label>
          <div className="flex flex-wrap gap-2">
            <AsyncButton size="sm" variant="outline" disabled={!book || !f.trackId} onClick={() => act("Estimate ready", estimate)}>Estimate cost (no charge)</AsyncButton>
            <AsyncButton size="sm" disabled={!book || !f.trackId} onClick={() => act("Job queued", () => studio("enqueue", { bookId: book, trackId: f.trackId, scriptVersion: Number(f.scriptVersion), speeds, modelKey: f.modelKey, voices, budgetId: f.budgetId || null, estimateEur: plan ? (plan.plan as Row[]).reduce((n, x) => n + (x.estimateEur ?? 0), 0) : null }), jobs.reload)}>Queue</AsyncButton>
            <AsyncButton size="sm" variant="secondary" onClick={() => act("Queue runner finished", () => studio("run_next", {}), jobs.reload)}>Run next job</AsyncButton>
          </div>
          {plan && (
            <div className="rounded-md border p-3 text-sm">
              {(plan.plan as Row[]).map((p) => <div key={p.speed}>{p.speed}: {p.estimateEur != null ? `€${Number(p.estimateEur).toFixed(4)}` : `no estimate (${p.estimateError})`} · {(p.requests as Row[]).length} request(s)</div>)}
              {plan.blockedBy && <p className="mt-2 text-destructive">A paid run would be refused now: {String(plan.reason)}</p>}
              <p className="mt-2 text-xs text-muted-foreground">Paid generation needs EDU_AUDIO_PAID_CALLS=enabled, an approved budget with a hard limit, a rights record and a verified rate. The server enforces all four.</p>
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between"><CardTitle className="text-base">Jobs</CardTitle><Button size="icon" variant="ghost" aria-label="Refresh jobs" onClick={jobs.reload}><RefreshCw className="h-4 w-4" /></Button></CardHeader>
        <CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>Track</TableHead><TableHead>Script</TableHead><TableHead>Status</TableHead><TableHead>Progress</TableHead><TableHead>Estimate</TableHead><TableHead>Note</TableHead><TableHead /></TableRow></TableHeader>
            <TableBody>{jobs.rows.map((j) => (
              <TableRow key={j.id}>
                <TableCell className="font-mono">{j.track_id}</TableCell><TableCell>v{j.script_version}</TableCell>
                <TableCell><Badge variant={j.status === "done" ? "default" : j.status === "uncertain" || j.status === "failed" ? "destructive" : "secondary"}>{j.status}</Badge></TableCell>
                <TableCell>{j.progress}%</TableCell><TableCell>{j.estimate_eur != null ? `€${Number(j.estimate_eur).toFixed(4)}` : "—"}</TableCell>
                <TableCell className="max-w-xs truncate text-xs">{j.status === "uncertain" ? "Billing uncertain: reconcile with the provider dashboard before any retry." : j.error}</TableCell>
                <TableCell>{j.status === "queued" && <AsyncButton size="sm" variant="ghost" onClick={() => act("Job cancelled", () => studio("cancel_job", { jobId: j.id }), jobs.reload)}>Cancel</AsyncButton>}</TableCell>
              </TableRow>))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
    </div>
  );
}

// ---------------------------------------------------------------- review
function Waveform({ url }: { url: string | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!url || !ref.current) return;
    let cancelled = false;
    (async () => {
      const buf = await (await fetch(url)).arrayBuffer();
      const ctx = new AudioContext();
      const audio = await ctx.decodeAudioData(buf);
      void ctx.close();
      if (cancelled || !ref.current) return;
      const c = ref.current, g = c.getContext("2d")!;
      const p = peaks(audio.getChannelData(0), c.width);
      g.clearRect(0, 0, c.width, c.height);
      g.fillStyle = getComputedStyle(c).color;
      p.forEach((v, x) => { const h = Math.max(1, v * c.height); g.fillRect(x, (c.height - h) / 2, 1, h); });
    })().catch(() => undefined);
    return () => { cancelled = true; };
  }, [url]);
  return <canvas ref={ref} width={800} height={80} className="h-20 w-full text-primary" aria-label="Waveform of the selected take" role="img" />;
}

function ReviewTab({ book }: { book: string }) {
  const takes = useRows("edu_audio_tracks", (q) => q.eq("book_id", book).in("state", ["generated", "in_review", "rejected", "approved"]).order("track_id").order("version", { ascending: false }), [book]);
  const [sel, setSel] = useState<Row | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [script, setScript] = useState("");
  const [ver, setVer] = useState<Row | null>(null);
  const [adj, setAdj] = useState<Row[]>([]);
  const [note, setNote] = useState("");
  const [asr, setAsr] = useState({ transcript: "", model: "" });
  const [up, setUp] = useState<{ file: File | null; speed: string; scriptVersion: string; performer: string; rightsHolder: string; licence: string; consentReference: string }>({ file: null, speed: "normal", scriptVersion: "1", performer: "", rightsHolder: "", licence: "", consentReference: "" });
  const open = useCallback(async (t: Row) => {
    setSel(t); setUrl(null); setVer(null); setAdj([]);
    const s = await load("edu_audio_scripts", (q) => q.eq("book_id", t.book_id).eq("track_id", t.track_id).eq("text_sha256", t.text_sha256).limit(1));
    setScript(s[0]?.script ?? "(no script version with this checksum)");
    const v = await load("edu_audio_verifications", (q) => q.eq("book_id", t.book_id).eq("track_id", t.track_id).eq("speed", t.speed).eq("version", t.version).order("id", { ascending: false }).limit(1));
    setVer(v[0] ?? null);
    if (v[0]) setAdj(await load("edu_audio_adjudications", (q) => q.eq("verification_id", v[0].id)));
    if (t.storage_path) setUrl((await studio<{ url: string }>("signed_url", { path: t.storage_path })).url);
  }, []);
  const diff = useMemo(() => (ver ? wordDiff(script, ver.asr_transcript) : []), [script, ver]);
  const sum = diffSummary(diff);
  const key = sel ? { bookId: sel.book_id, trackId: sel.track_id, speed: sel.speed, version: sel.version } : {};
  const refresh = () => { takes.reload(); if (sel) void open(sel); };
  return (
    <div className="space-y-3">
    <LoadState sets={[takes]} />
    <div className="grid gap-4 lg:grid-cols-3">
      <Card>
        <CardHeader><CardTitle className="text-base">Takes</CardTitle></CardHeader>
        <CardContent className="max-h-[32rem] space-y-1 overflow-auto">
          {takes.rows.map((t) => (
            <button key={`${t.track_id}-${t.speed}-${t.version}`} onClick={() => void open(t)} className={`flex w-full items-center justify-between rounded-md border px-2 py-1 text-left text-sm ${sel === t ? "border-primary" : ""}`}>
              <span className="font-mono">{t.track_id} · {t.speed} · v{t.version}{t.source === "human" ? " · human" : ""}</span>
              <Badge variant={stateTone[t.state] ?? "outline"}>{t.state}</Badge>
            </button>
          ))}
        </CardContent>
      </Card>
      <div className="space-y-4 lg:col-span-2">
        {sel && (
          <Card>
            <CardHeader><CardTitle className="text-base">{sel.track_id} · {sel.speed} · v{sel.version} <span className="ml-2 font-mono text-xs text-muted-foreground">{String(sel.audio_sha256).slice(0, 12)}…</span></CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <Waveform url={url} />
              {url && <audio controls src={url} className="w-full" />}
              <p className="text-xs text-muted-foreground">{sel.disclosure}</p>
              <div className="grid gap-3 md:grid-cols-2">
                <div><Label>Reference script</Label><pre className="mt-1 whitespace-pre-wrap rounded-md border p-2 text-sm">{script}</pre></div>
                <div>
                  <Label>Recognition transcript {ver ? `(${ver.asr_model})` : ""}</Label>
                  {ver ? (
                    <p className="mt-1 rounded-md border p-2 text-sm leading-7">
                      {diff.map((o, i) => o.op === "same" ? <span key={i}>{o.hyp} </span>
                        : o.op === "missing" ? <del key={i} className="bg-destructive/15 px-0.5" title="In the script, not heard">{o.ref} </del>
                        : o.op === "extra" ? <ins key={i} className="bg-amber-500/20 px-0.5 no-underline" title="Heard, not in the script">{o.hyp} </ins>
                        : <mark key={i} className="bg-amber-500/30 px-0.5" title={`Script: ${o.ref}`}>{o.hyp} </mark>)}
                    </p>
                  ) : <p className="mt-1 text-sm text-muted-foreground">No verification recorded for this take yet.</p>}
                  {ver && <p className="mt-1 text-xs text-muted-foreground">{sum.errors} word difference(s) in {sum.words} words. A recogniser can mishear correct speech; every difference needs a human decision.</p>}
                </div>
              </div>
              {!ver && (
                <div className="space-y-2 rounded-md border p-3">
                  <Label>Record verification from an independent recogniser run</Label>
                  <Textarea aria-label="ASR transcript" rows={3} value={asr.transcript} onChange={(e) => setAsr({ ...asr, transcript: e.target.value })} />
                  <Input aria-label="ASR model" placeholder="Recogniser model (e.g. whisper-small int8)" value={asr.model} onChange={(e) => setAsr({ ...asr, model: e.target.value })} />
                  <AsyncButton size="sm" onClick={() => act("Verification recorded", () => studio("record_verification", { ...key, script, providerTranscript: null, asrTranscript: asr.transcript, asrModel: asr.model }), refresh)}>Record verification</AsyncButton>
                </div>
              )}
              {ver && (ver.discrepancies as Row[]).length > 0 && (
                <div className="space-y-1">
                  <Label>Discrepancies</Label>
                  {(ver.discrepancies as Row[]).map((d) => {
                    const done = adj.find((a) => a.discrepancy_index === d.index);
                    return (
                      <div key={d.index} className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-mono">#{d.index} {d.source}: “{d.expected ?? ""}” → “{d.heard ?? ""}”</span>
                        {done ? <Badge variant={done.decision === "recogniser_error" ? "secondary" : "destructive"}>{done.decision}</Badge> : <>
                          <AsyncButton size="sm" variant="outline" onClick={() => act("Adjudicated", () => studio("adjudicate", { verificationId: ver.id, index: d.index, decision: "recogniser_error", note: note || "Listened: speech matches the script" }), refresh)}>Recogniser error</AsyncButton>
                          <AsyncButton size="sm" variant="destructive" onClick={() => act("Adjudicated", () => studio("adjudicate", { verificationId: ver.id, index: d.index, decision: "genuine_error", note: note || "Listened: speech differs from the script" }), refresh)}>Genuine error</AsyncButton>
                        </>}
                      </div>
                    );
                  })}
                </div>
              )}
              <Textarea aria-label="Review note" rows={2} placeholder="Pronunciation and linguistic notes (umlauts, vowel length, stress, ich-/ach-Laut, numbers, endings, speaker continuity)" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="flex flex-wrap gap-2">
                {sel.state === "generated" && <AsyncButton size="sm" onClick={() => act("Submitted for review", () => studio("submit_review", key), refresh)}><Send className="mr-1 h-4 w-4" />Submit for review</AsyncButton>}
                {ver && <AsyncButton size="sm" variant="outline" onClick={() => act("Pronunciation pass recorded", () => studio("pronunciation", { verificationId: ver.id, verdict: "pass", notes: note }), refresh)}>Pronunciation: pass</AsyncButton>}
                {ver && <AsyncButton size="sm" variant="outline" onClick={() => act("Pronunciation fail recorded", () => studio("pronunciation", { verificationId: ver.id, verdict: "fail", notes: note }), refresh)}>Pronunciation: fail</AsyncButton>}
                {sel.state === "in_review" && ver && <AsyncButton size="sm" onClick={() => act("Approved", () => studio("approve", { ...key, verificationId: ver.id }), refresh)}><ShieldCheck className="mr-1 h-4 w-4" />Approve</AsyncButton>}
                {(sel.state === "generated" || sel.state === "in_review") && <AsyncButton size="sm" variant="destructive" onClick={() => act("Rejected", () => studio("reject", { ...key, reason: note }), refresh)}>Reject (note is the reason)</AsyncButton>}
              </div>
              <p className="text-xs text-muted-foreground">Approval is refused unless every difference is adjudicated, pronunciation passed, a rights record exists and a different admin from the one who made the take approves it.</p>
            </CardContent>
          </Card>
        )}
        <Card>
          <CardHeader><CardTitle className="text-base">Upload a human recording</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <div className="grid gap-2 md:grid-cols-3">
              <Input aria-label="Track id for upload" placeholder="Track id" value={sel?.track_id ?? ""} readOnly />
              <select aria-label="Speed" className="h-10 rounded-md border bg-background px-2 text-sm" value={up.speed} onChange={(e) => setUp({ ...up, speed: e.target.value })}><option>normal</option><option>slow</option></select>
              <Input aria-label="Script version for upload" placeholder="Script version" value={up.scriptVersion} onChange={(e) => setUp({ ...up, scriptVersion: e.target.value })} />
              <Input aria-label="Performer" placeholder="Performer" value={up.performer} onChange={(e) => setUp({ ...up, performer: e.target.value })} />
              <Input aria-label="Rights holder" placeholder="Rights holder" value={up.rightsHolder} onChange={(e) => setUp({ ...up, rightsHolder: e.target.value })} />
              <Input aria-label="Consent reference" placeholder="Signed consent reference" value={up.consentReference} onChange={(e) => setUp({ ...up, consentReference: e.target.value })} />
            </div>
            <Input aria-label="Licence" placeholder="Licence (scope, media, territory)" value={up.licence} onChange={(e) => setUp({ ...up, licence: e.target.value })} />
            <Input aria-label="Audio file" type="file" accept="audio/mpeg,audio/wav,.mp3,.wav" onChange={(e) => setUp({ ...up, file: e.target.files?.[0] ?? null })} />
            <AsyncButton size="sm" disabled={!sel || !up.file} onClick={() => act("Recording uploaded", async () => studio("upload_human", { bookId: book, trackId: sel!.track_id, speed: up.speed, scriptVersion: Number(up.scriptVersion), audioBase64: await fileToBase64(up.file!), rights: { performer: up.performer, rightsHolder: up.rightsHolder, licence: up.licence, consentReference: up.consentReference } }), takes.reload)}><Mic className="mr-1 h-4 w-4" />Upload as new version</AsyncButton>
          </CardContent>
        </Card>
      </div>
    </div>
    </div>
  );
}

// ---------------------------------------------------------------- publishing
function PublishTab({ book }: { book: string }) {
  const approved = useRows("edu_audio_tracks", (q) => q.eq("book_id", book).eq("state", "approved").order("track_id"), [book]);
  const pubs = useRows("edu_audio_publications", (q) => q.eq("book_id", book).is("withdrawn_at", null).order("track_id"), [book]);
  const meta = useRows("edu_audio_track_meta", (q) => q.eq("book_id", book), [book]);
  const slug = (track: string) => meta.rows.find((m) => m.track_id === track)?.stable_slug as string | undefined;
  const [reason, setReason] = useState("");
  const reload = () => { approved.reload(); pubs.reload(); };
  return (
    <div className="space-y-3">
    <LoadState sets={[approved, pubs, meta]} />
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader><CardTitle className="text-base">Approved, ready to publish</CardTitle></CardHeader>
        <CardContent className="space-y-1">
          {approved.rows.map((t) => (
            <div key={`${t.track_id}-${t.speed}-${t.version}`} className="flex items-center justify-between text-sm">
              <span className="font-mono">{t.track_id} · {t.speed} · v{t.version}</span>
              <AsyncButton size="sm" onClick={() => act("Published", () => studio("publish", { bookId: book, trackId: t.track_id, speed: t.speed, version: t.version }), reload)}>Publish</AsyncButton>
            </div>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle className="text-base">Published</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <Input aria-label="Withdrawal reason" placeholder="Reason for a withdrawal" value={reason} onChange={(e) => setReason(e.target.value)} />
          {pubs.rows.map((p) => {
            const s = slug(p.track_id);
            const link = s ? stablePlaybackUrl(s) : null;
            return (
              <div key={p.id} className="flex items-start gap-3 border-b pb-3">
                {link && <QRCodeSVG value={link} size={88} aria-label={`QR code for ${link}`} />}
                <div className="space-y-1 text-sm">
                  <div className="font-mono">{p.track_id} · {p.speed} · v{p.version}</div>
                  {link && <a className="break-all text-primary underline" href={link}>{link}</a>}
                  <div className="font-mono text-xs text-muted-foreground">sha256 {String(p.audio_sha256).slice(0, 16)}…</div>
                  <AsyncButton size="sm" variant="outline" onClick={() => act("Withdrawn. The stable link stops now; a cached copy at the old file address expires within about a minute", () => studio("withdraw", { bookId: book, trackId: p.track_id, speed: p.speed, reason }), reload)}>Withdraw</AsyncButton>
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
    </div>
  );
}

// ---------------------------------------------------------------- reporting and audit
function ReportTab() {
  const report = useRows("edu_audio_report");
  const audit = useRows("edu_audio_audit", (q) => q.order("id", { ascending: false }).limit(200));
  return (
    <div className="space-y-3">
    <LoadState sets={[report, audit]} />
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle className="text-base">Report</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>Book</TableHead><TableHead>Tracks</TableHead><TableHead>Approved</TableHead><TableHead>In review</TableHead><TableHead>Rejected</TableHead><TableHead>Published</TableHead><TableHead>Billing uncertain</TableHead></TableRow></TableHeader>
            <TableBody>{report.rows.map((r) => <TableRow key={r.book_id}><TableCell>{r.title}</TableCell><TableCell>{r.tracks}</TableCell><TableCell>{r.approved_versions}</TableCell><TableCell>{r.in_review}</TableCell><TableCell>{r.rejected}</TableCell><TableCell>{r.published}</TableCell><TableCell>{r.jobs_uncertain}</TableCell></TableRow>)}</TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle className="text-base">Audit trail</CardTitle></CardHeader>
        <CardContent className="max-h-[28rem] overflow-auto">
          <Table>
            <TableHeader><TableRow><TableHead>When</TableHead><TableHead>Actor</TableHead><TableHead>Entity</TableHead><TableHead>Action</TableHead><TableHead>Track</TableHead><TableHead>State</TableHead></TableRow></TableHeader>
            <TableBody>{audit.rows.map((a) => <TableRow key={a.id}><TableCell className="text-xs">{new Date(a.at).toLocaleString()}</TableCell><TableCell className="font-mono text-xs">{String(a.actor ?? "system").slice(0, 8)}</TableCell><TableCell>{String(a.entity).replace("edu_audio_", "")}</TableCell><TableCell>{a.action}</TableCell><TableCell className="font-mono">{a.book_id}/{a.track_id}</TableCell><TableCell>{a.details?.from_state ? `${a.details.from_state} → ${a.details.state}` : a.details?.state ?? a.details?.status ?? ""}</TableCell></TableRow>)}</TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
    </div>
  );
}

export default function AdminAudioStudio() {
  const [book, setBook] = useState("");
  return (
    <div className="container mx-auto max-w-7xl space-y-4 p-4">
      <div className="flex items-center gap-2"><AudioLines className="h-6 w-6 text-primary" /><h1 className="text-2xl font-semibold">Audio Production Studio</h1>{book && <Badge variant="outline">{book}</Badge>}</div>
      <p className="text-sm text-muted-foreground">Educational recordings for every book and language. No recording is approved automatically.</p>
      <Tabs defaultValue="books">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="books"><BookOpen className="mr-1 h-4 w-4" />Books and scripts</TabsTrigger>
          <TabsTrigger value="queue" disabled={!book}>Generation</TabsTrigger>
          <TabsTrigger value="review" disabled={!book}><ListChecks className="mr-1 h-4 w-4" />Review</TabsTrigger>
          <TabsTrigger value="publish" disabled={!book}>Publishing</TabsTrigger>
          <TabsTrigger value="report">Report and audit</TabsTrigger>
        </TabsList>
        <TabsContent value="books"><BooksTab book={book} setBook={setBook} /></TabsContent>
        <TabsContent value="queue">{book && <QueueTab book={book} />}</TabsContent>
        <TabsContent value="review">{book && <ReviewTab book={book} />}</TabsContent>
        <TabsContent value="publish">{book && <PublishTab book={book} />}</TabsContent>
        <TabsContent value="report"><ReportTab /></TabsContent>
      </Tabs>
    </div>
  );
}
