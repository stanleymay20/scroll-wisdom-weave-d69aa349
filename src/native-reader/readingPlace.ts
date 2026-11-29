export const PLACE_KEY = 'scrolllibrary-offline-beta-place-v1';
export interface ReadingPlace { chapter: number; anchor: string | null; offset: number; font: number; dark: boolean }
export const defaultPlace: ReadingPlace = { chapter: 0, anchor: null, offset: 0, font: 18, dark: false };

export function loadReadingPlace(storage: Pick<Storage, 'getItem'>, chapterCount: number): ReadingPlace {
  try {
    const value = JSON.parse(storage.getItem(PLACE_KEY) ?? 'null');
    if (!value || !Number.isInteger(value.chapter) || value.chapter < 0 || value.chapter >= chapterCount) return { ...defaultPlace };
    return {
      chapter: value.chapter,
      anchor: typeof value.anchor === 'string' ? value.anchor : null,
      offset: typeof value.offset === 'number' && Number.isFinite(value.offset) ? Math.max(0, value.offset) : 0,
      font: [18, 20, 22].includes(value.font) ? value.font : 18,
      dark: value.dark === true,
    };
  } catch { return { ...defaultPlace }; }
}

export function saveReadingPlace(storage: Pick<Storage, 'setItem'>, place: ReadingPlace): boolean {
  try { storage.setItem(PLACE_KEY, JSON.stringify(place)); return true; } catch { return false; }
}