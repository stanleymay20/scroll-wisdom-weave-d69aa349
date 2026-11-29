// Network-free paragraph navigation shared by connected and bundled readers.
export function findCurrentParagraphAnchor(contentRef: HTMLElement | null): string | null {
  if (!contentRef) return null;
  const paragraphs = contentRef.querySelectorAll('[data-paragraph-id], [data-sentence-index], h2, h3, p, .md-p, .md-h2, .md-h3');
  const viewportMid = window.innerHeight / 2;
  let bestEl: Element | undefined;
  let bestDist = Infinity;
  for (const el of paragraphs) {
    const dist = Math.abs(el.getBoundingClientRect().top - viewportMid);
    if (dist < bestDist) { bestDist = dist; bestEl = el; }
  }
  if (!bestEl) return null;
  const pid = bestEl.getAttribute('data-paragraph-id');
  if (pid) return pid;
  const sentence = bestEl.getAttribute('data-sentence-index');
  if (sentence) return `sentence:${sentence}`;
  const text = bestEl.textContent?.trim().slice(0, 80);
  return text ? `text:${text}` : null;
}

export function scrollToAnchor(contentRef: HTMLElement | null, anchor: string): boolean {
  if (!contentRef || !anchor) return false;
  // Compare attributes rather than interpolating untrusted storage into selectors.
  if (!anchor.startsWith('text:')) {
    for (const el of contentRef.querySelectorAll('[data-paragraph-id], [data-sentence-index]')) {
      const match = anchor.startsWith('sentence:')
        ? el.getAttribute('data-sentence-index') === anchor.slice(9)
        : el.getAttribute('data-paragraph-id') === anchor;
      if (match) { el.scrollIntoView({ behavior: 'instant', block: 'center' }); return true; }
    }
  }
  const text = anchor.startsWith('text:') ? anchor.slice(5) : anchor;
  for (const el of contentRef.querySelectorAll('h2, h3, p, .md-p, .md-h2, .md-h3, [data-sentence-index]')) {
    const match = (el.textContent?.trim().length ?? 0) > 5 && el.textContent?.trim().startsWith(text.slice(0, 60));
    if (match) { el.scrollIntoView({ behavior: 'instant', block: 'center' }); return true; }
  }
  return false;
}