import { de } from './de';
import { en } from './en';
import { ja } from './ja';
import { ko } from './ko';
import { zhHans } from './zh-Hans';
import { zhHant } from './zh-Hant';
import type { CompassDir, Locale, Strings } from './types';

export type { CompassDir, Locale, Strings };

export const LANG_OPTIONS: readonly { value: Locale; short: string; label: string }[] = [
  { value: 'en', short: 'EN', label: 'English' },
  { value: 'de', short: 'DE', label: 'Deutsch' },
  { value: 'ja', short: '日本語', label: '日本語' },
  { value: 'zh-Hans', short: '简体', label: '简体中文' },
  { value: 'zh-Hant', short: '繁體', label: '繁體中文' },
  { value: 'ko', short: '한국어', label: '한국어' },
];

const DICTS: Record<Locale, Strings> = {
  en,
  de,
  ja,
  'zh-Hans': zhHans,
  'zh-Hant': zhHant,
  ko,
};

const KEY = 'sol-lang';
const VALID = new Set<Locale>(['en', 'de', 'ja', 'zh-Hans', 'zh-Hant', 'ko']);

export function normalizeLocale(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (VALID.has(trimmed as Locale)) return trimmed as Locale;
  const lower = trimmed.toLowerCase();
  if (lower === 'de' || lower.startsWith('de-')) return 'de';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  if (
    lower === 'zh-hant' ||
    lower.startsWith('zh-hant-') ||
    lower.startsWith('zh-tw') ||
    lower.startsWith('zh-hk') ||
    lower.startsWith('zh-mo')
  ) {
    return 'zh-Hant';
  }
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh-Hans';
  if (lower.startsWith('en')) return 'en';
  return null;
}

function readSavedLang(): Locale | null {
  try {
    const saved = localStorage.getItem(KEY);
    return saved && VALID.has(saved as Locale) ? (saved as Locale) : null;
  } catch {
    return null;
  }
}

function initial(): Locale {
  if (typeof location !== 'undefined') {
    try {
      const fromUrl = normalizeLocale(new URLSearchParams(location.search).get('lang'));
      if (fromUrl) return fromUrl;
    } catch {
      // ignore malformed URL
    }
  }
  return readSavedLang() ?? 'en';
}

function syncHtmlLang(locale: Locale): void {
  if (typeof document !== 'undefined') {
    if (document.documentElement) document.documentElement.lang = locale;
    document.title = DICTS[locale].pageTitle;
  }
}

let current: Locale = typeof window === 'undefined' ? 'en' : initial();
syncHtmlLang(current);

const listeners = new Set<() => void>();

export const lang = (): Locale => current;
export const t = (): Strings => DICTS[current];

export function setLang(next: Locale): void {
  if (!VALID.has(next) || next === current) return;
  current = next;
  syncHtmlLang(next);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // storage blocked; keep for this visit
  }
  for (const fn of listeners) fn();
}

export function onLang(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function canvasFontStack(locale: Locale = current): string {
  switch (locale) {
    case 'ja':
      return "Inter, 'Hiragino Sans', 'Noto Sans JP', 'Yu Gothic UI', 'Meiryo', system-ui, sans-serif";
    case 'zh-Hans':
      return "Inter, 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', system-ui, sans-serif";
    case 'zh-Hant':
      return "Inter, 'PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei', system-ui, sans-serif";
    case 'ko':
      return "Inter, 'Apple SD Gothic Neo', 'Noto Sans KR', 'Malgun Gothic', system-ui, sans-serif";
    default:
      return "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif";
  }
}

/**
 * Detects a matching non-English browser language solely to highlight the language switcher.
 * Never auto-switches away from English so visitors never suspect locale-based geolocation.
 */
export function suggestedLang(langs?: readonly string[]): Locale | null {
  if (current !== 'en') return null;
  if (!langs && readSavedLang() !== null) return null;
  const list = langs ?? (typeof navigator !== 'undefined' ? navigator.languages ?? [navigator.language] : []);
  for (const entry of list) {
    const mapped = normalizeLocale(entry);
    if (mapped && mapped !== 'en') return mapped;
    if (mapped === 'en') return null;
  }
  return null;
}

export function localizeDir(dir: string): string {
  const dirs = DICTS[current].dirs as Record<string, string>;
  return dirs[dir] ?? dir;
}

let enRegionLookup: Map<string, string> | null = null;
const displayNamesCache = new Map<Locale, Intl.DisplayNames | null>();

const REGION_ALIASES: Record<string, string> = {
  'United States': 'US',
  'United States of America': 'US',
  'United Kingdom': 'GB',
  'UK': 'GB',
  'South Korea': 'KR',
  'Korea': 'KR',
  'North Korea': 'KP',
  'Taiwan': 'TW',
  'Hong Kong': 'HK',
  'Macau': 'MO',
  'Macao': 'MO',
  'Russia': 'RU',
  'Czech Republic': 'CZ',
  'Czechia': 'CZ',
  'DR Congo': 'CD',
  'Democratic Republic of the Congo': 'CD',
  'Republic of the Congo': 'CG',
  'Ivory Coast': 'CI',
  "Côte d'Ivoire": 'CI',
  'Vietnam': 'VN',
  'Turkey': 'TR',
  'Türkiye': 'TR',
  'UAE': 'AE',
  'United Arab Emirates': 'AE',
  'Myanmar': 'MM',
  'Trinidad and Tobago': 'TT',
  'Bosnia and Herzegovina': 'BA',
  'Cabo Verde': 'CV',
  'Reunion': 'RE',
};

function getRegionCode(englishName: string): string | null {
  if (!enRegionLookup) {
    enRegionLookup = new Map<string, string>();
    for (const [alias, code] of Object.entries(REGION_ALIASES)) {
      enRegionLookup.set(alias.toLowerCase(), code);
    }
    try {
      const enNames = new Intl.DisplayNames(['en'], { type: 'region' });
      for (let a = 65; a <= 90; a++) {
        for (let b = 65; b <= 90; b++) {
          const code = String.fromCharCode(a, b);
          const name = enNames.of(code);
          if (name && name !== code && !enRegionLookup.has(name.toLowerCase())) {
            enRegionLookup.set(name.toLowerCase(), code);
          }
        }
      }
    } catch {
      // Intl.DisplayNames unavailable
    }
  }
  return enRegionLookup.get(englishName.trim().toLowerCase()) ?? null;
}

export function localizeCountry(englishCountry: string): string {
  if (!englishCountry || current === 'en') return englishCountry;
  const code = getRegionCode(englishCountry);
  if (!code) return englishCountry;
  let dn = displayNamesCache.get(current);
  if (dn === undefined) {
    try {
      dn = new Intl.DisplayNames([current], { type: 'region', style: 'short' });
    } catch {
      dn = null;
    }
    displayNamesCache.set(current, dn);
  }
  return dn?.of(code) ?? englishCountry;
}

const GERMAN_CITIES: Record<string, string> = {
  Hanover: 'Hannover',
  Cologne: 'Köln',
  Munich: 'München',
  Nuremberg: 'Nürnberg',
  Vienna: 'Wien',
  Zurich: 'Zürich',
  Geneva: 'Genf',
  Warsaw: 'Warschau',
  Milan: 'Mailand',
  Turin: 'Turin',
  Prague: 'Prag',
  Brussels: 'Brüssel',
  Copenhagen: 'Kopenhagen',
  Strasbourg: 'Straßburg',
};

function localizeCity(city: string): string {
  return current === 'de' ? (GERMAN_CITIES[city] ?? city) : city;
}

export function formatCountrySuffix(city: string, rawCountry: string): string {
  const localized = localizeCountry(rawCountry);
  if (!localized || localized.trim().toLowerCase() === city.trim().toLowerCase()) return '';
  const sep = current === 'en' || current === 'de' ? ', ' : current === 'ja' ? '・' : ' · ';
  return `${sep}${localized}`;
}

export function formatPlace(city: string, rawCountry: string): string {
  const displayCity = localizeCity(city);
  return `${displayCity}${formatCountrySuffix(displayCity, rawCountry)}`;
}
