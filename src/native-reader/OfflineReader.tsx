import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BookOpen, ChevronLeft, ChevronRight, List, Moon, Sun, Type, Library, WifiOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MarkdownRenderer } from '@/components/reader/MarkdownRenderer';
import { offlineStorage } from '@/lib/offlineStorage';
import { findCurrentParagraphAnchor, scrollToAnchor } from '@/lib/readerAnchors';
import { defaultPlace, loadReadingPlace, saveReadingPlace, type ReadingPlace } from './readingPlace';
import { sampleBook } from './sampleBook';
import logo from '../../public/favicon.png';

export default function OfflineReader() {
  const [place, setPlace] = useState<ReadingPlace>(() => {
    try { return loadReadingPlace(localStorage, sampleBook.chapters.length); } catch { return { ...defaultPlace }; }
  });
  const [view, setView] = useState<'reader' | 'library' | 'contents'>('reader');
  const [saved, setSaved] = useState(true);
  const [cacheStatus, setCacheStatus] = useState('Bundled on device');
  const contentRef = useRef<HTMLDivElement>(null);
  const latest = useRef(place);
  const restoring = useRef(false);
  const chapter = sampleBook.chapters[place.chapter] ?? sampleBook.chapters[0];

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        await offlineStorage.cacheBook({ ...sampleBook, chapters: sampleBook.chapters.map(ch => ({ ...ch, cachedAt: Date.now() })) });
        for (const ch of sampleBook.chapters) await offlineStorage.cacheChapter(ch);
        const cached = await offlineStorage.getBook(sampleBook.id);
        if (active && cached?.chapters.length === sampleBook.chapters.length) setCacheStatus('Available offline');
      } catch { if (active) setCacheStatus('Bundled on device · cache unavailable'); }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', place.dark);
    latest.current = place;
  }, [place]);

  useLayoutEffect(() => {
    if (view !== 'reader') return;
    restoring.current = true;
    const frame = requestAnimationFrame(() => {
      const current = latest.current;
      if (!current.anchor || !scrollToAnchor(contentRef.current, current.anchor)) window.scrollTo({ top: current.offset, behavior: 'instant' });
      restoring.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [place.chapter, view]);

  useEffect(() => {
    if (view !== 'reader') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const persist = () => {
      if (restoring.current || !contentRef.current) return;
      const next = { ...latest.current, anchor: findCurrentParagraphAnchor(contentRef.current), offset: window.scrollY };
      latest.current = next;
      try { setSaved(saveReadingPlace(localStorage, next)); } catch { setSaved(false); }
    };
    const onScroll = () => { clearTimeout(timer); timer = setTimeout(persist, 150); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') persist(); };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', persist);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer); persist();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', persist);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [view, place.chapter]);

  const update = (next: ReadingPlace) => {
    latest.current = next;
    setPlace(next);
    try { setSaved(saveReadingPlace(localStorage, next)); } catch { setSaved(false); }
  };
  const openChapter = (index: number) => {
    if (index < 0 || index >= sampleBook.chapters.length) return;
    // Flush current position before switching, then establish a clean new chapter.
    restoring.current = true;
    update(index === place.chapter ? { ...latest.current } : { ...latest.current, chapter: index, anchor: null, offset: 0 });
    setView('reader');
    if (index === place.chapter && view === 'reader') restoring.current = false;
  };
  const openView = (next: 'library' | 'contents') => {
    if (view === 'reader') update({ ...latest.current, anchor: findCurrentParagraphAnchor(contentRef.current), offset: window.scrollY });
    setView(next); window.scrollTo(0, 0);
  };

  return <div className="beta-shell bg-background text-foreground font-body">
    <header className="beta-toolbar sticky z-20 border-b border-border bg-background">
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-2 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <img src={logo} alt="" className="h-8 w-8 shrink-0" />
          <div><p className="font-semibold">ScrollLibrary</p><p className="text-xs text-muted-foreground">Offline reader beta</p></div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="icon" aria-label="Library" title="Library" onClick={() => openView('library')}><Library /></Button>
          <Button variant="ghost" size="icon" aria-label="Contents" title="Contents" onClick={() => openView('contents')}><List /></Button>
          <Button variant="ghost" size="icon" aria-label={place.dark ? 'Light theme' : 'Dark theme'} title={place.dark ? 'Light theme' : 'Dark theme'} onClick={() => update({ ...latest.current, dark: !place.dark })}>{place.dark ? <Sun /> : <Moon />}</Button>
        </div>
      </div>
    </header>
    <main className="mx-auto max-w-3xl px-5 py-7 sm:px-10">
      {view === 'reader' ? <>
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>Chapter {place.chapter + 1} of {sampleBook.chapters.length}</span>
          <Button variant="secondary" size="sm" aria-label="Change text size" title="Change text size" onClick={() => update({ ...latest.current, font: place.font === 22 ? 18 : place.font + 2 })}><Type />{place.font}</Button>
        </div>
        <p className="mt-5 text-sm text-primary">{sampleBook.title}</p>
        <h1 className="mt-2 font-display text-3xl leading-tight">{chapter.title}</h1>
        <p className="mt-3 text-xs text-muted-foreground">{sampleBook.author}</p>
        <article className="beta-chapter mt-8 font-display" data-font={place.font} ref={contentRef} key={chapter.id} aria-label={`Chapter ${place.chapter + 1}`}>
          <MarkdownRenderer content={chapter.content} />
        </article>
        <div className="mt-10 border-t border-border pt-6">
          {place.chapter + 1 < sampleBook.chapters.length
            ? <Button className="w-full" onClick={() => openChapter(place.chapter + 1)}>Next chapter<ChevronRight /></Button>
            : <><p className="mb-4 font-display text-xl">End of the sample</p><Button variant="outline" onClick={() => openView('library')}><Library />Back to library</Button></>}
        </div>
      </> : <>
        <h1 className="font-display text-3xl">{view === 'library' ? 'Your offline library' : 'Contents'}</h1>
        <div className="mt-7 flex items-start gap-4 border-b border-border pb-6">
          <div className="flex h-24 w-16 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground"><BookOpen className="h-9 w-9" /></div>
          <div className="min-w-0"><h2 className="font-display text-2xl">{sampleBook.title}</h2><p className="mt-2 text-sm text-muted-foreground">Original sample · 2 chapters</p><p className="mt-2 text-xs text-primary">{cacheStatus}</p></div>
        </div>
        <nav aria-label="Chapters" className="mt-4 divide-y divide-border">
          {sampleBook.chapters.map((ch, index) => <Button key={ch.id} variant="ghost" className="h-auto min-h-16 w-full justify-between whitespace-normal rounded-none py-4 text-left" onClick={() => openChapter(index)}><span><span className="mr-3 text-muted-foreground">{index + 1}.</span>{ch.title}</span><ChevronRight className="shrink-0" /></Button>)}
        </nav>
        <Button className="mt-6 w-full" onClick={() => openChapter(place.chapter)}><BookOpen />Resume chapter {place.chapter + 1}</Button>
        <section className="mt-10 border-t border-border pt-6" aria-label="Offline availability">
          <h2 className="flex items-center gap-2 font-semibold"><WifiOff className="h-4 w-4" />Offline edition</h2>
          <p className="mt-3 text-sm text-muted-foreground">Sign-in, cloud library, AI, audio, purchases, and publishing are unavailable in this offline beta. No account data is included.</p>
          <p className="mt-3 text-sm text-muted-foreground">Reading progress stays on this device and is removed if app data is cleared.</p>
        </section>
      </>}
    </main>
    <footer className="beta-footer fixed inset-x-0 bottom-0 z-20 border-t border-border bg-background">
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-2 px-4 pt-3">
        <Button variant="ghost" size="icon" aria-label="Previous chapter" title="Previous chapter" disabled={place.chapter === 0} onClick={() => openChapter(place.chapter - 1)}><ChevronLeft /></Button>
        <p role="status" className="text-center text-xs text-muted-foreground">{saved ? 'Place saved on device' : 'Place not saved · device storage unavailable'}<br />Chapter {place.chapter + 1} / {sampleBook.chapters.length}</p>
        <Button variant="ghost" size="icon" aria-label="Next chapter" title="Next chapter" disabled={place.chapter === sampleBook.chapters.length - 1} onClick={() => openChapter(place.chapter + 1)}><ChevronRight /></Button>
      </div>
    </footer>
  </div>;
}