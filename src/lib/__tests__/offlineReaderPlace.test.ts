import { describe, it, expect, vi } from 'vitest';
import { defaultPlace, loadReadingPlace, saveReadingPlace, PLACE_KEY } from '../../native-reader/readingPlace';
import { scrollToAnchor } from '../readerAnchors';

describe('offline reading place', () => {
  it('retains chapter, paragraph and preferences across reopening without a server', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
    const place = { chapter: 1, anchor: 'text:A useful note', offset: 650, font: 22, dark: true };
    expect(saveReadingPlace(storage, place)).toBe(true);
    expect(loadReadingPlace(storage, 2)).toEqual(place);
    expect(data.has(PLACE_KEY)).toBe(true);
  });
  it('rejects corrupted or out-of-range places rather than opening a missing chapter', () => {
    for (const raw of ['{', '{"chapter":-1}', '{"chapter":2}', '{"chapter":0.5}']) {
      expect(loadReadingPlace({ getItem: () => raw }, 2)).toEqual(defaultPlace);
    }
  });
  it('reports storage denial instead of claiming a successful save', () => {
    expect(saveReadingPlace({ setItem: () => { throw new Error('denied'); } }, defaultPlace)).toBe(false);
  });
  it('clamps invalid offsets and unsupported font choices', () => {
    expect(loadReadingPlace({ getItem: () => '{"chapter":0,"offset":-80,"font":999}' }, 2)).toEqual(defaultPlace);
  });
  it('handles malformed paragraph anchors without selector injection', () => {
    const content = document.createElement('article');
    content.innerHTML = '<p data-paragraph-id="safe">A paragraph.</p>';
    expect(scrollToAnchor(content, '"] *')).toBe(false);
  });
  it('preserves the connected reader’s paragraph, sentence, and legacy text fallback', () => {
    for (const anchor of ['safe', 'sentence:7', 'text:A useful paragraph', 'A useful paragraph']) {
      const content = document.createElement('article');
      content.innerHTML = '<p data-paragraph-id="safe" data-sentence-index="7">A useful paragraph for reading.</p>';
      const paragraph = content.querySelector('p');
      if (!paragraph) throw new Error('Missing paragraph');
      paragraph.scrollIntoView = vi.fn();
      expect(scrollToAnchor(content, anchor)).toBe(true);
      expect(paragraph.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'center' });
    }
  });
});