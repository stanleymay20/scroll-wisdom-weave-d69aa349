/**
 * Stable playback page for a printed link or QR code: /listen/:slug.
 * Plays only published, approved recordings from storage. It never calls a speech provider, so a book's audio keeps
 * working after any provider retires a model. Repetition follows the track's documented policy.
 */
import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { REPETITION_LABEL } from "@/lib/audioStudio";

type Pub = { title: string; speed: string; public_path: string; audio_sha256: string; published_at: string; repetition_policy: string; purpose: string };

export default function ListenTrack() {
  const { slug = "" } = useParams();
  const [rows, setRows] = useState<Pub[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc("edu_audio_public_lookup", { _slug: slug }).then(({ data, error }: { data: Pub[] | null; error: unknown }) => {
      if (error) setFailed(true); else setRows(data ?? []);
    });
  }, [slug]);
  const url = (p: string) => supabase.storage.from("edu-audio-published").getPublicUrl(p).data.publicUrl;
  return (
    <div className="container mx-auto max-w-xl p-4">
      <Card>
        <CardHeader><CardTitle>{rows?.[0]?.title || "Audio track"}</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          {failed && <p role="alert" className="text-sm text-destructive">This recording could not be loaded. Please try again later.</p>}
          {rows && rows.length === 0 && <p className="text-sm text-muted-foreground">No recording has been published for this track yet.</p>}
          {rows?.map((p) => (
            <div key={p.speed} className="space-y-1">
              <div className="text-sm font-medium">{p.speed === "slow" ? "Slow recording" : "Normal speed"}</div>
              <audio controls preload="none" src={url(p.public_path)} className="w-full" />
            </div>
          ))}
          {rows?.[0] && <p className="text-xs text-muted-foreground">{REPETITION_LABEL[rows[0].repetition_policy]}</p>}
        </CardContent>
      </Card>
    </div>
  );
}
